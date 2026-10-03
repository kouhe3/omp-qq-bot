# tencent_qq_bot — 给 omp 接 QQ Bot 消息渠道

把 QQ 私聊/群聊接成 **IRC 风格 peer**：QQ 来消息 → omp 会话里出现一条 `irc:incoming` 卡片并唤起一轮；模型用 `write` 回 `agent://qq-c2c-<openid>` 就发回 QQ。

## 1. 能不能直接用腾讯官方的 openclaw-qqbot？不能

`tencent-connect/openclaw-qqbot` 是 **OpenClaw 插件**：`openclaw.plugin.json` 声明 `channels:["qqbot"]` + `preload.cjs`，代码只认 `openclaw/plugin-sdk` 的 `PluginRuntime`（其 `src/adapter/contract.ts` 里 `REQUIRED` 是空数组，其余能力全是 OPTIONAL + 降级路径）。omp 的扩展面是 `ExtensionAPI`，没有 `channel`/`inbound`/`reply.dispatch` 这类契约，移植等于重写。

**可复用的是它的底座**：`@tencent-connect/qqbot-nodejs`（腾讯官方协议级 SDK，纯 ESM，唯一依赖 `ws`）—— access token、WS 分片/心跳/RESUME、`msg_seq`、媒体上传、分块大文件全都在里面。本扩展只写「桥接」，不写协议。

## 2. 架构

```
QQ 用户/群 ──WS──▶ QQBot SDK ──▶ InboundEvent ──▶ 准入策略 ──▶ 斜杠命令拦截
                                                                   │ 未命中
                                                                   ▼
                                                    peer 目录（AgentRegistry 注册替身）
                                                                   │
                                             主会话 deliverIrcMessage → irc:incoming 卡片 + 唤起一轮
                                                                   │
                              兜底：一轮结束对方仍没收到任何出站 → remind / relay（见 §6）
                                                                   │
QQ 用户/群 ◀──HTTP── SDK ◀── deliverIrcMessage ◀── IrcBus ◀── 模型 write agent://qq-…
```

| QQ 概念 | omp 侧 | 说明 |
|---|---|---|
| 私聊对象（user openid） | peer `qq-c2c-<openid>` | 小写、无 `:`（`agent://` 的 authority 会被 URL 解析成 host:port） |
| 群（group openid） | peer `qq-group-<openid>` | 群成员是消息正文里的署名，不是新 peer |
| 入站消息 | `irc:incoming` 自定义卡片 | 由宿主 `IrcBridge` 生成，空闲时唤起一轮，流式中作为 aside |
| 出站 `write` | QQ 被动回复（带 `msg_id`） | SDK 自动递增 `msg_seq` |

### 为什么是「鸭子类型 peer」

omp 没有给外部渠道留注册口（全仓无 `registerChannel`/`channelAdapter`）。可用的事实：

- 出站：`IrcBus` 只要求 `registry.get(id).session.deliverIrcMessage(msg)`（`irc/bus.ts:171`）——peer 的 session 可以是替身；
- 入站：主会话自己的 `deliverIrcMessage` 就是宿主生成卡片/唤起轮次的入口（`session/irc-bridge.ts:177`）；
- 其余对 `ref.session` 的访问全是可选链，或被 `status === "running"` 挡住（`job-control.ts:436`、`agent-hub-renderer.ts:111`、`history-protocol.ts:392`、`registry-helpers.ts:52`）——peer 用 `status:"idle"` + 下面这几个成员即可：

```ts
{
  isStreaming: false, messages: [], deliverIrcMessage(), drainPendingIrcInboxMessages(), dispose(),
  // 下面是「拒绝被查看」的那两个（见 §6.5）：Hub 聚焦路径会读它们，缺了就崩。
  subscribe(), agent: { getPendingToolResults(), n() },
}
```

**接触面全部集中在 `src/peers.ts`**，omp 升级时只需审这一处。

## 3. 安装与配置

```bash
cd ~/.omp/agent/extensions/tencent_qq_bot
bun install
bun x tsc --noEmit   # 类型检查
bun test             # 115 项单测
bun run e2e          # 九段端到端（不需要 QQ 凭据；e2e:tui / e2e:hub 起真 TUI）
```

`<agentDir>/qqbot.json`（可选；**不配也能加载**，只是不连网关，`/qq status` 会说缺什么）：

```json
{
  "appId": "你的AppID",
  "appSecret": "你的AppSecret",
  "markdown": false,
  "groups": "*",
  "requireMention": true,
  "groupHistory": 5,
  "replyFallback": "remind",
  "commands": { "enabled": true, "inGroups": false, "allowFrom": [], "forward": [], "panel": false }
}
```

环境变量覆盖同名项：`QQBOT_APP_ID`、`QQBOT_APP_SECRET`、`QQBOT_MARKDOWN`、`QQBOT_GROUPS`、`QQBOT_REQUIRE_MENTION`、`QQBOT_GROUP_HISTORY`、`QQBOT_TRANSPORT`(`websocket`/`mock`)、`QQBOT_MOCK_DIR`、`QQBOT_REPLY_FALLBACK`、`QQBOT_COMMANDS`、`QQBOT_COMMANDS_IN_GROUPS`、`QQBOT_COMMAND_ALLOW_FROM`、`QQBOT_COMMAND_FORWARD`、`QQBOT_COMMAND_PANEL`、`QQBOT_FORCE`（强抢单实例锁）。

配置文件路径 `QQBOT_CONFIG_PATH`（**不配也可**，默认 = `<agentDir>/qqbot.json`）：指到别处即可让第二份实例读另一份配置，或让测试/脚本与机器上真实的 `qqbot.json` 隔离（指向一个不存在的路径＝全默认）。

状态目录 `QQBOT_STATE_DIR`（**不配也可**，默认 = agentDir）：peer 表 `qqbot-peers.json` 与单实例锁 `qqbot.lock/` 的落脚处。指向别处即可在同一台机器上跑第二份互不干扰的实例，或让测试不污染真实状态。

| 默认 | 值 | 代价 |
|---|---|---|
| `requireMention` | `true` | 不 @ 的群消息看不到（QQ 平台本身也不推未 @ 消息） |
| `groups` | `"*"` | 靠 @ 门控；想收窄填群白名单 |
| `commands.inGroups` | `false` | 群里任何人都能发命令太危险，默认只在私聊可用 |
| `commands.forward` | `[]` | 不把 omp 命令暴露给 QQ（omp 命令太多，见 §6） |
| `commands.panel` | `false` | 不擅自产生平台侧状态；要装用 `/qq panel` |
| `replyFallback` | `"remind"` | 见 §6 |

## 4. 用法

模型侧（主会话）：

```
write  path: "agent://qq-c2c-a1b2c3d4e5f6a7b8"  content: "收到"
```

`qq` 工具（`loadMode: essential`）：

| action | 作用 |
|---|---|
| `list` | 列出已知 QQ 会话（与 `/qq list`、QQ 侧 `/list` 同名同格式） |
| `send` | 显式发文本 |
| `media` | 发图片/视频/语音/文件（`write` 只能发文本） |
| `status` | 连接状态、凭据、单实例锁归属 |
| `alias` | 给长 openid 起人话名 |
| `panel` | 用 REST API 注册/复用 QQ 指令面板（幂等） |

`/qq` 命令（人在 TUI 用）：`help` / `status`（默认） / `connect` / `disconnect` / `list` / `log <peer> [条数]` / `send <peer> <正文>` / `alias <peer> <名字>` / `allow <peer|openid|clear>` / `panel` / `restart`；`/qq help`（或 `/qq ?`）就地列出全部，未认识的子命令也会带上这份清单。

`/qq send <peer> <正文>` 是 daemon / 运维的宿主侧入口：`omp --mode rpc` 里 `prompt("/qq send <peer> 正文")` 就够，**不起模型轮次**、不占上下文。正文按原样送出——换行、连续空格、行首缩进都保留（只去首尾空白，见 `src/command-args.ts`）；引用支持 peer id / openid / 别名 / 显示名，别名含空格时按「最短命中前缀」解析，剩下的全是正文（`/qq alias` 的引用、`/qq log` 的引用同一套口径；`/qq allow` 仍只吃单个 token 或 `clear`）。它走的是和模型出站同一条路（被动回复、写转录、清「待回复」标记），渠道没在跑时回绝并提示 `/qq connect`。

**状态栏**（每个 omp 会话各自一格，抬头就知道这个会话在不在收 QQ 消息）：

| 状态栏 | 含义 |
|---|---|
| `QQ ● 已连接（3 会话）` | 本会话持有渠道，QQ 消息进的是这个会话 |
| `QQ ◌ 连接中…` | 已接管、正在连网关（websocket 要等 `ready`）；连接过程在后台，不阻塞会话启动 |
| `QQ ⚠ 连接失败（/qq connect 重试）` | 启动期就失败（凭据错、拿 token 失败），原因在日志里 |
| `QQ ○ 其它进程持有（pid 1234）` | 另一个 omp 会话在收；在这边发 `/qq connect` 会被拒 |
| `QQ ○ 未连接（/qq connect）` | 没人持有，本会话可以接手 |
| `QQ ⨯ 未配置` | 缺 AppID/AppSecret（此时不占锁，见 §6.1） |

换手流程：A 里 `/qq disconnect` → B 里 `/qq connect`（peer 表从磁盘恢复，B 能继续 `write agent://<peer>`）。B 的状态**不需要手动刷**：没连着时每 10s 只读看一眼锁文件。

**看完整消息**（主会话的 irc 卡片正文有 8000 字符上限，超了会写「内容过长已截断」）：

| 入口 | 谁能用 | 说明 |
|---|---|---|
| `/qq log <peer> [条数]` | 人（TUI） | 打印最近 N 条转录（含头部：完整转录文件路径；单条 >2000 字符按条截断并提示看文件） |
| `qq log`（工具动作） | 模型 | 同一份渲染（`formatTranscriptDigest`），条数参数 `limit` |
| Agent Hub → 选中该 peer → `⏎` | 人（TUI） | `⏎` 的标签是 `Open transcript`，但实现在 advisor/aborted/collab 之外一律走 `focusAgentSession` → peer 得到明确拒绝（§6.5）。宿主支持「转录端点」（扩展已声明 `transcriptOnly`）后这个键才会渲染该文件 |
| `omp render <转录文件> --plain` | 人（终端） | **今天就能看**：把 peer 的 jsonl 丢进宿主自己的转录渲染管线（`omp render`，同一套组件） |
| ~~`read history://<peer-id>`~~ | 模型 | **实测无效**：宿主的 resolve 先取 `ref.session.messages`（替身是空数组），文件分支根本走不到 → 只回一行标题。别再教模型用这条 |

转录文件（`<QQBOT_STATE_DIR>/qqbot-transcripts/<peer-id>.jsonl`，宿主会话 jsonl 格式）：

- 记的是**原文**（含群聊他人发言），仅本机可见；单文件超 4 MB 自动轮转（保留尾部 512 KB 的完整行），`tail` 只读文件尾 256 KB。
- peer 被 LRU 淘汰或 `forget` 后文件**保留**（历史不因目录淘汰而消失；想清就删该目录）。
- POSIX 上目录按 `0700`、文件按 `0600` 创建；文件名由 peerId 派生（有损映射，真实 openid 不会撞）。
- 记录口径：过了准入策略的入站原文（含被命令层拦下、被静音的）＋ 我们发出的每条出站——渠道收发的全量账，不是「模型看过什么」。

QQ 侧斜杠命令（客户端拦截）：`/help`、`/status`、`/list`、`/alias`、`/ping`、`/usage`、`/compact`、`/stop`、`/quiet on|off`；支持 `/命令?` 查用法；未认识的 `/xxx` 当普通消息交给模型（不静默吞）。

## 5. QQ 平台的能力边界（官方文档口径）

| 能力 | 结论 |
|---|---|
| 斜杠命令 | 平台提供**指令面板**：管理端配置（≤24 条）或 **REST `POST /v2/panels`**（10 QPM，每机器人 ≤20 面板、每面板 ≤20 项、`name` ≤14 字符、`desc` ≤30；c2c/group 支持 `target_type=specific` + `user_openids`/`group_openids`）。**但用户点选后下发的仍是普通文本**，匹配与执行必须自己在客户端做（openclaw 插件原话：intercepted before reaching the AI queue） |
| 历史消息查询 | **不支持**。群/单聊只有 `POST /v2/{groups,users}/…/messages`（发送）与 `DELETE`（撤回）；要上下文只能自己缓存（宿主的 `historyBuffer`/`quoteRef` 同理） |
| 被动回复窗口 | 单聊 **60 分钟 / 同一 msg_id 最多 4 次**；群聊 **5 分钟 / 最多 5 次**；相同 `msg_id+msg_seq` 重复发送会失败 |
| 主动消息 | 可发但有限频；用户可在客户端关闭；单聊另有 `is_wakeup` 互动召回（每周期 1 条） |
| 群消息范围 | 只推 @了机器人 的消息 |
| 输入态 | 仅私聊可用（`msg_type=6`），窗口约 60s |
| 撤回 | 发送后 2 分钟内 |

超长回复按 `REPLY_BUDGET`（私聊 4 / 群聊 5 条）截断并记 warn。

指令面板是**只创建不更新**的（`POST /v2/panels` 幂等按 `remark` 查重）：命令改名后已注册的面板里仍是旧条目，需要先在管理端删掉旧面板再 `/qq panel`。

## 6. 五个「平台/宿主限制 → 设计决定」

### 6.1 单实例锁（多开 omp 会怎样）

QQ 不是 mailbox：多个进程用同一 AppID 各建一条 WS，就会**各自**收到同一条消息、各自唤起一轮、各自回复；而且 SDK 的 `msg_seq` 是进程内计数，两个进程用相同 `msg_id+msg_seq` 发送会被平台拒绝。peer 列表文件也会互相覆盖。本机每个顶层 omp 会话都是 `kind:"main"`，都会走到启动分支——这不是理论问题。

因此：`<agentDir>/qqbot.lock/`（`mkdir` 原子）+ `meta.json` 心跳。

| 情形 | 行为 |
|---|---|
| 先到者 | 持有锁，连网关、写 peer 文件 |
| 后到者 | 只旁观：不连网关、不写文件；状态栏显示占用者 pid；`/qq connect` 会被拒；没连着时每 10s 只读看一眼锁 |
| 谁写 peer 表 | **只有锁持有者**：每个写入点都过 `lock.owned` 闸门（`/qq disconnect`、会话退出也一样）。非持有者（未配凭据、别的进程在收）的 peer 目录本来就是空的，无条件落盘会把持有者刚存下的别名与 `lastMsgId` 覆盖成空表 |
| 持有者退出 | 释放锁（只删自己那份）；后到者下一次轮询就能看到"未连接（/qq connect）" |
| 没配凭据的会话 | **不抢锁**（抢了只会挡住能连通的那个）；状态栏 `QQ ⨯ 未配置` |
| 锁的获取时机 | **只在真正要连的时候**（`/qq connect` 或启动成功路径）——构造 runtime 时抢锁会让「开个 omp 会话」就在真实 agentDir 里留下锁与 peer 文件 |
| 启动失败（凭据错、平台拒绝） | 立刻放锁并记日志，不占着位置 |
| 主动换手 | A `/qq disconnect` → B `/qq connect`（peer 表从磁盘恢复） |
| 持有者被 SIGKILL | 心跳超 90s（`staleMs`）后被接管 |
| 抢锁撞上创建窗口（`mkdir` 完成、`meta.json` 还没落盘）/ `meta.json` 损坏 | 用**锁目录 mtime** 当心跳兜底：新鲜就不接管；真的坏了（目录也旧）超 `staleMs` 才接管。没有这道兜底时两个进程会同时判赢——各自收消息、各自回（`e2e:lock` 实际撞到过） |
| 想强抢 | `QQBOT_FORCE=1` |

e2e 断言：两个进程、一条入站 → **恰好一条回复、恰好一个进程起轮次**（`test/e2e-single-instance.ts`）。

### 6.2 斜杠命令：能转发的只有扩展命令

- 平台没有"注册命令的 HTTP API"（面板 ≠ 命令处理），所以拦截与执行都在客户端；
- 内建命令（`/compact`、`/usage`、`/model`…）**无法从扩展转发**：调度在 TUI 输入控制器（`input-controller.ts:973`）与 RPC 模式（`rpc-mode.ts:1148` 调 `executeAcpBuiltinSlashCommand`），而 `session.prompt("/x")` 只派发扩展/自定义/文件命令（`agent-session.ts:6849-6880`）；那个 builtin 执行器**没有从包入口导出**，扩展拿不到；
- 于是 `/usage`、`/compact` 做成**原生代理**（`session.getContextUsage()` / `session.compact()`），全模式可用；`commands.forward` 只对扩展/文件命令有意义，默认空。

### 6.3 「模型以为自己回了」——reply fallback

模型对 peer 场景的惯例是把答案写在自己的输出里，而宿主对**主 agent 不做任何代发**（`prompts/system/irc-incoming.md`：No one replies on your behalf）→ 一轮跑完、QQ 那边什么都没收到，模型却以为答了。

`src/reply-guard.ts`：入站投给模型时登记「对方在等回复」，任何出站（write/tool/命令回复/`/qq send`）清掉标记；`agent_end`（且 `willContinue !== true`）时按 `replyFallback` 兜底：

| 模式 | 行为 |
|---|---|
| `remind`（默认） | 注入一条 aside 提醒（`qq:reply-reminder`），**同一个入站只提醒一次**，避免与模型 ping-pong |
| `relay` | 直接把该轮最后一段助手正文发给对方（与宿主对子 agent 的 wake-relay 同构），对方永远不至于收不到话 |
| `off` | 只记日志 |

e2e 用 `--tools=read` 去掉 `write` 工具来**确定性地**证明这条兜底路径（`test/e2e-reply-fallback.ts`）。

### 6.4 宿主 30s handler 硬超时：出网调用一律有界

宿主对扩展 handler 有 **30s 硬超时**：超时会被记成整个扩展的错误
（`Extension "…/index.ts" error: handler timed out after 30000ms`，`runner.ts:1526`），RPC 模式下发 `extension_error` 帧。

踩过的坑：SDK 的 `QQBot.start()` 契约是「**在 stop 或被 abort 之前一直挂着**」（官方文档原话），
`await bot.start()` 会在 token 拿到、网关开始连接后永远不返回 → `session_start` handler 被砍。

现在的纪律：

| 位置 | 做法 | 出处 |
|---|---|---|
| `SdkTransport.start()` | 只等「首个结果」（网关 `ready` 或启动期报错），最多 15s；到点视为仍在连接（后台继续），生命周期 promise 只挂 `.catch` 记录 | `src/transports/sdk.ts` |
| `session_start` | 连网关 **fire-and-forget**，不 await；中间状态交给状态栏（连接中 → 已连接/连接失败）与日志 | `index.ts` |
| 渠道层出网调用 | `withTimeout`：启动 15s / 发送 15s / 停止 5s / REST 15s（`DEFAULT_CHANNEL_TIMEOUTS`，可注入更小值做单测） | `src/timeout.ts` |
| 启动失败 | **放锁** + 写日志 + 状态栏 `⚠ 连接失败`（不占着位置、不静默） | `index.ts` |

回归测试：`test/channel.test.ts`（transport 永不 resolve → 有界失败）、`test/e2e-sdk-guard.ts`（真实 sdk 路径 40s 内无超时帧、状态收敛到「连接失败」、锁被放掉）。

### 6.5 Agent Hub 点 QQ peer：明确拒绝，而不是崩

症状：在 Agent Hub 里点 QQ peer →
`undefined is not an object (evaluating 'this.ctx.viewSession.agent.getPendingToolResults')`。

原因：Hub 的聚焦路径（`session-focus-controller#attach`）把 `registry.get(id).session` **当真实 `AgentSession`** 用，
而 peer 的 session 是替身。执行顺序决定了挡在哪：

```
focusAgent → #attach(target)
  ├─ ctx.clearTransientSessionUi()
  ├─ eventController.resetTranscriptAnchors()   ← 这里就会读 viewSession.agent.*
  │    └─ #seedHeldCompletionsFromPendingResults() → viewSession.agent.getPendingToolResults()  ← 崩在这
  ├─ target.subscribe(...)                      ← 走到这说明上一关过了
  ├─ statusLine.setSession(target, id)          ← 状态栏会读一大堆真实成员
  └─ renderInitialMessages → restorePendingToolResults()
```

做法：替身在这两处**主动抛可读错误**——`agent.getPendingToolResults()`（HEAD 里叫 `agent.n()`，两个名字都留着）与 `subscribe()`。
宿主 `#attach` 的 catch 会退回主会话，`input-controller#focusResolvedAgent` 把 message 当状态显示，于是用户看到的是
「QQ 会话 <id> 是外部渠道端点，不是可查看的 omp 子会话（用 /qq status 看连接状态）」。

不做的事：不去凑齐真实 `AgentSession` 的面。那是一条无底洞（`statusLine.setSession` 会读 context/model/todos/job snapshot…），
而且凑出来也只是个空壳视图——QQ 的真实对话在主会话里，不在 peer 上。

回归测试：`test/e2e-hub.ts`（真 TUI：双击 ← 开 Hub → 选中 peer → enter → 支持 `transcriptOnly` 的宿主断言转录视图渲染，18.4.x 断言可读拒绝；两版都断言无 JSC 崩溃、`/qq log` 能打出完整原文），另有 `test/peers.test.ts` 的单测钉住替身这两个成员。

**为什么进不去转录视图（源码定位，18.4.3 / 18.4.4 / repo HEAD 一致）**：Hub 的 `#activateAgent` 只在
`kind === "advisor" || status === "aborted" || collab guest || 无 focusAgent` 时走 `openChat(id)`（即 `AgentTranscriptViewer`）；
peer 是 `kind: "sub"` + `status: "idle"`，于是走 `focusAgentSession` → `ensureLive` 里
`if (ref.session) return ref.session` 把替身原样交出去 → `#attach` 撞上 refusal。也就是说：
**转录视图本身存在、也读 `ref.sessionFile`（peer 已经挂了这个路径），缺的只是「⏎ 该不该走它」的判断。**

宿主需要的唯一扩展点（→ 本仓库已备好 feature issue 草稿，见 `tasks/`）：让 ref 能声明「我是转录端点，没有可聚焦的实时会话」。扩展这边已经按
`transcriptOnly: true` 注册（`src/peers.ts`）——18.4.4 的 `AgentRegistry.register` 逐字段拷贝，认不得这个键就丢弃，
所以旧宿主上无副作用；支持它的宿主上，Hub `⏎` 会直接渲染 `sessionFile`（真 TUI 验过：8300+ 字符那条消息的结尾在视图里可见）。

顺带一个**必须**的格式要求（实测，两种崩溃）：宿主转录渲染管线（`omp render` 与 Hub 转录视图共用
`ChatTranscriptBuilder`）对 assistant 条目的 `usage` 形状很挑——
**① 省略 `usage`**：Hub 视图在 `chat-transcript-builder.ts:428` 读 `message.usage.cacheRead` 抛错
（`omp render` 因为消息先被归一化而侥幸能跑，两条路行为不一致）；
**② `usage` 存在但缺 `cost`**：两条路都在 `usage-row.ts:74` 读 `usage.cost.total` 抛
`TypeError: undefined is not an object`，视图整个起不来。
所以 `src/transcript.ts` 写 assistant 条目时带一份**零成本且字段全**的 `usage`（渠道正文没有 token 计费口径）。

## 7. 审批与阻塞（与 QQ 的边界）

| 路径 | 宿主行为 | 出处 |
|---|---|---|
| 工具审批，无 UI | **fail-closed**：`tool_approval_resolved(false, "no interactive UI available")` + 报错给三条出路 | `wrapper.ts:365-380` |
| 工具审批，有 UI 但没人按 | 一直等（审批对话框**没有超时**） | `wrapper.ts:401` |
| `ask` | `ask.timeout` 默认 **0（禁用）**，可设 15/30/…s 到点自动选推荐项；plan mode 强制禁用；无 UI 时连 `ask` 工具都不注册 | `settings.ts:1118`、`ask.ts:577,696` |

结论与设计约束：**审批人唯一**（谁持有会话 UI 谁批，QQ 只做 ingress，绝不做 approver）；`tool_approval_requested/_resolved` 对扩展只是**观察事件**，没有答复通道，所以 QQ 侧一律靠"只放行无副作用命令 + `commands.allowFrom` 白名单 + 写类工具保持 `approval:"write"`"。参考实现：robomp（omp 自带 GitHub bot，`python/robomp/`）跑 `omp --mode rpc`，客户端 `auto_handle_ui_requests()` 把 confirm 默认判 False、select/input/editor 直接 cancel，再用任务硬超时（默认 2400s）兜底——**无人应答一律收敛，不挂起**。

## 8. 验证

`bun test`（115 项）：准入策略、peer 目录（注册/淘汰/别名/持久化自洽）、正文格式化、斜杠命令路由、`/qq` 参数切分（10 项：verb + 原样余量、引用候选与「最短命中」、多行正文不被压平）、单实例锁（19 项，含只读 `peekBotLock`、`mkdir`→`meta` 创建窗口与 `touch` 刷新目录心跳）、reply guard（14 项）、状态栏文案（8 项）、配置加载（文件/环境变量优先级、`QQBOT_CONFIG_PATH`）、渠道出网预算（4 项，含「transport 永不 resolve 也不挂死」的回归）、peer 转录格式与终端净化（11 项）。

`bun run e2e` 九段（真实 omp 进程 + 模型，走 `mock` 传输层落盘收发，不需要 QQ 凭据）：

| 脚本 | 断言 |
|---|---|
| `test/e2e-mock.ts` | QQ 消息 → `irc:incoming` 卡片 → 模型 `write agent://qq-c2c-…` → outbox 收到正文（带被动回复 `msg_id`） |
| `test/e2e-slash.ts` | `/help` 就地回复，且**没有模型轮次**、没有上下文注入 |
| `test/e2e-single-instance.ts` | 两个进程一条入站 → 恰好一条回复、恰好一个进程起轮次 |
| `test/e2e-reply-fallback.ts` | 无 `write` 工具时，兜底把该轮正文发给对方 |
| `test/e2e-tool.ts` | `qq` 工具 `status`/`list`/`log` 可用；peer 跨进程从磁盘恢复；`log` 返回转录原文 |
| `test/e2e-send.ts` | 宿主侧 `/qq send <peer> <正文>`（17 断言）：RPC `prompt` 派发、**零模型轮次**（`prompt_result.agentInvoked=false` + 5s 内无 `agent_start`）、outbox 收到正文且带被动回复 `msg_id`、那条出站也写进 peer 转录、多行正文原样（换行/连续空格/行首缩进）、含空格的别名能设也能当引用、缺正文与找不到 peer 都回绝且不发任何东西 |
| `test/e2e-tui.ts` | **真 TUI**（PTY + `OMP_TUI_DEBUG` 命名管道驱动输入、读绘制窗口）：状态栏四种状态、入站后会话数实时 +1、非持有者被拒、A 断开后 B 靠轮询发现并接手且恢复出 peer 表 |
| `test/e2e-hub.ts` | **真 TUI 驱动 Agent Hub**（13 断言）：双击 ← 打开 → 选中 peer → enter（宿主支持 `transcriptOnly` 时断言**转录视图渲染出那条 8300+ 字符消息的结尾**；18.4.x 上断言可读拒绝且 SKIP 该条）；`/qq log`、`/qq help`、`/qq list` 的真实输出。`QQBOT_E2E_OMP=<cli.ts>` 可指向源码 checkout 的宿主 |
| `test/e2e-sdk-guard.ts` | 真实 `websocket` 路径 + 假凭据：40s 内**没有** `handler timed out` / `extension_error` 帧，状态栏从「连接中」收敛到「连接失败」，失败原因进日志，且失败后放掉单实例锁；另跑一个**完全没配凭据**的会话：照常启动、不占锁、不写 peer 表 |

`test/e2e-tui.ts` 用 `QQBOT_STATE_DIR` 指向临时目录，不污染真实 `agentDir`。

## 9. 已知限制

- 未接的场景：QQ 频道（guild）/频道私信、Webhook 传输（配置位已留）、定时主动推送、内联键盘按钮与审批（omp 有自己的审批流，不做双份）。
- **真实 QQ 网关路径（`transport: websocket`）尚未用真实凭据验证**；SDK 调用面按官方文档与 SDK 类型实现，行为未在真机确认。指令面板注册同理（REST 形状已按官方文档实现，未真机跑过）。
- 内建 TUI 命令无法转发（§6.2），`commands.forward` 默认空——一旦加入 `qq`，QQ 侧白名单用户就能用 `/qq send <别的 peer> 正文` 跨会话发送、乃至 `/qq disconnect`（§7 的审批边界同理，放开前先想清楚）。
- 输入态保活靠 `ctx.setInterval`（裸定时器抛错会拆会话，已避开）。

## 10. 文件结构

```
index.ts                扩展入口：装配、生命周期、/qq 命令、reply fallback 接线
src/config.ts           qqbot.json + env 配置
src/types.ts            内部数据契约（与 SDK/宿主解耦）
src/peer-id.ts          peer id 编解码
src/peers.ts            peer 目录 + AgentRegistry 替身（鸭子类型接触面都在这里）
src/bridge.ts           入站 → 主会话 deliverIrcMessage
src/channel.ts          渠道编排：准入 → 拦截 → 投递；出站发送
src/commands.ts         QQ 侧斜杠命令路由（含 /usage、/compact 原生代理）
src/reply-guard.ts      「一轮结束仍没回复」的兜底策略
src/panels.ts           REST /v2/panels 指令面板（幂等）
src/inbound-text.ts     入站正文（署名/引用/附件/群上下文）
src/policy.ts           准入策略（纯函数）
src/command-args.ts     `/qq` 参数切分（verb + 原样余量、引用候选）
src/status.ts           状态栏文案（纯函数）+ 写入那一格
src/timeout.ts          出网调用预算（withTimeout / DEFAULT_CHANNEL_TIMEOUTS）
src/tool.ts             qq 工具
src/lock.ts             单实例锁（acquire / 只读 peek）
src/transports/sdk.ts   真实 QQ 网关（官方 SDK + 中间件链）
src/transports/mock.ts  文件落盘传输层（e2e/离线联调）
test/                   115 项单测 + 九段 e2e（真 TUI、Agent Hub、真实 sdk 路径守卫）
```
