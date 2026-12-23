# tencent_qq_bot — 给 omp 接 QQ Bot 消息渠道

把 QQ 私聊/群聊接成 omp 里的一条**独立渠道**：QQ 来消息 → 主会话里出现一条 `qq:incoming` 卡片并唤起一轮；模型用 `qq` 工具的 `send` 回消息，人用 `/qq` 命令看状态、看完整消息、发消息。

**刻意不接 IRC**：上游 omp 的 IRC（`IrcBus` / `deliverIrcMessage` / `irc:incoming` / `agent://<peer>`）是给 omp 内部 agent 之间通信设计的，不是给外部渠道准备的。借用它会把渠道卷进一串不相干的语义：`write agent://all` 广播会把外部渠道也算成收件人、Agent Hub 会把渠道端点当真实会话去 attach、`history://` 会先读替身的空 `messages`。这条渠道只需要「收得进来、发得出去」两个面，所以：

- **入站**：`pi.sendMessage(customType: "qq:incoming", { deliverAs: "steer", triggerTurn: true })`——流式中作为 live steer **打断**当前 run，空闲时唤起一轮（与 omp IRC 对 subagent 的入站一致：`IrcBridge.deliver` 流式中 `agent.steer(...)`、空闲 `wakeForIrc`）；
- **出站**：`qq` 工具（模型）与 `/qq send` 命令（人/daemon）——QQ 会话不是 omp 子会话，**不注册进 AgentRegistry**。

代价（有意取舍）：宿主对主 agent 不做任何代发，模型必须显式调用发送面；一轮结束对方还没收到时由 `replyFallback` 兜底（§6.3）。

## 1. 能不能直接用腾讯官方的 openclaw-qqbot？不能

`tencent-connect/openclaw-qqbot` 是 **OpenClaw 插件**：`openclaw.plugin.json` 声明 `channels:["qqbot"]` + `preload.cjs`，代码只认 `openclaw/plugin-sdk` 的 `PluginRuntime`（其 `src/adapter/contract.ts` 里 `REQUIRED` 是空数组，其余能力全是 OPTIONAL + 降级路径）。omp 的扩展面是 `ExtensionAPI`，没有 `channel`/`inbound`/`reply.dispatch` 这类契约，移植等于重写。

**可复用的是它的底座**：`@tencent-connect/qqbot-nodejs`（腾讯官方协议级 SDK，纯 ESM，唯一依赖 `ws`）—— access token、WS 分片/心跳/RESUME、`msg_seq`、媒体上传、分块大文件全都在里面。本扩展只写「桥接」，不写协议。

## 2. 架构

```
QQ 用户/群 ──WS──▶ QQBot SDK ──▶ InboundEvent ──▶ 准入策略 ──▶ 斜杠命令拦截
                                                                   │ 未命中
                                                                   ▼
                                                    会话目录（内存 + qqbot-peers.json）
                                                                   │
                                      主会话 pi.sendMessage → qq:incoming 卡片 + 唤起一轮
                                                                   │
                              兜底：一轮结束对方仍没收到任何出站 → remind / relay（见 §6）
                                                                   │
QQ 用户/群 ◀──HTTP── SDK ◀── qq 工具 send / 命令 ◀── 模型（或人）
```

| QQ 概念 | omp 侧 | 说明 |
|---|---|---|
| 私聊对象（user openid） | 会话 `qq-c2c-<openid>` | 小写、无 `:`/`/`（会出现在工具参数、文件名与 TUI 文本里） |
| 群（group openid） | 会话 `qq-group-<openid>` | 群成员是消息正文里的署名，不是新会话 |
| 入站消息 | `qq:incoming` 自定义卡片 | 扩展自己注入（`src/bridge.ts`），空闲时唤起一轮，流式中打断当前 run |
| 出站 | QQ 被动回复（带 `msg_id`） | `qq` 工具 send / `/qq send`；SDK 自动递增 `msg_seq` |

### 与宿主之间只有两个面

omp 没有给外部渠道留注册口（全仓无 `registerChannel`/`channelAdapter`），而渠道也不需要：注入口与发送口都是公开的扩展 API。

```ts
// 入站（src/bridge.ts）：注入面来自当前会话的扩展工厂；宿主每次主会话 session_start
// 都会把工厂重绑到新会话，所以 runtime 里存的是可变对象、方法跟着换代（`inject.sendMessage`）
pi.sendMessage(
  { customType: "qq:incoming", content, display: true, attribution: "agent" },
  { deliverAs: "steer", triggerTurn: true },
);
```

- 投递模式由宿主按 `isStreaming` 分派（`AgentSession.#dispatchCustomMessage`）：流式中 `deliverAs: "steer"` → `agent.steer(message)` 打断当前 run；空闲 → `triggerTurn` 起一轮。同一套 `steer` 语义也是 IRC 入站用的，渠道不必自己判断会话状态。

- 投递**没有失败分支**：宿主把 `sendMessage` 的错误收敛进自己的错误通道，扩展侧看不到回执——所以渠道不再需要「暂存待投」队列（旧版为 `deliverIrcMessage` 返回 false 而写）。
- `attribution: "agent"`：宿主的 `attribution` 是「这条消息谁发起的」记账口径（只有 `"user"` / `"agent"` 两个值），并且只有 `"user"` 才被宿主算成「用户输入」（`clearQueue` 的编辑器回填、最近用户活动时间都只认它）。QQ 入站虽然是外面的人在说话，但它在 omp 里不是**本机操作者**敲的字——回填进操作者的编辑器、拿它刷新「最近用户活动」都是错的，所以入站卡片与 `qq:reply-reminder` 一律标 `"agent"`。
- 正文在注入前过 `stripControl`（`src/sanitize.ts`）：卡片正文会进宿主**不做转义**的 TUI 文本组件，QQ 消息是不可信输入。
- 出站两个入口（工具的 `send`、命令的 `/qq send`）走同一条 `QqChannel.sendText`：被动回复优先、写转录、清「待回复」标记。

## 3. 安装与配置

```bash
cd ~/.omp/agent/extensions/tencent_qq_bot
bun install
bun x tsc --noEmit   # 类型检查
bun test             # 157 项单测
bun run e2e          # 九段端到端（不需要 QQ 凭据；e2e:tui / e2e:log 起真 TUI）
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
| `requireMention` | `true` | 群聊仅 @机器人 时投递进会话；未 @ 的群消息只写转录不唤起模型（需 QQ 平台开启「接收所有消息」，否则平台只推 @ 消息） |
| `groups` | `"*"` | 靠 @ 门控；想收窄填群白名单 |
| `commands.inGroups` | `false` | 群里任何人都能发命令太危险，默认只在私聊可用 |
| `commands.allowFrom` | `[]` | **空 = 私聊不限**：谁能给机器人发私聊，谁就能用 `/stop`（打断当前一轮）、`/compact`（压缩你的上下文）、`/quiet`、`/alias`。要收窄就填允许的 openid（见 §7） |
| `commands.forward` | `[]` | 不把 omp 命令暴露给 QQ（omp 命令太多，见 §6）；渠道保留名 `qq` 一律拒绝转发（§9） |
| `commands.panel` | `false` | 不擅自产生平台侧状态；要装用 `/qq panel` |
| `replyFallback` | `"remind"` | 见 §6 |

## 4. 用法

模型侧（主会话）用 `qq` 工具：

```
{"action":"send","peer":"qq-c2c-a1b2c3d4e5f6a7b8","text":"收到"}
```

`qq:incoming` 卡片末尾就是这一行用法（`peer` 是该会话的 id），所以模型不必记 id。

`qq` 工具（`loadMode: essential`）：

| action | 作用 |
|---|---|
| `list` | 列出已知 QQ 会话（与 `/qq list`、QQ 侧 `/list` 同名同格式） |
| `send` | **回消息就靠它**：`peer` + `text` |
| `log` | 读最近 N 条**完整**消息（卡片正文有 8000 字符上限） |
| `media` | 发图片/视频/语音/文件 |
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

换手流程：A 里 `/qq disconnect` → B 里 `/qq connect`（会话表从磁盘恢复，B 能继续用同一批 id/别名与 `lastMsgId`）。B 的状态**不需要手动刷**：没连着时每 10s 只读看一眼锁文件。

**看完整消息**（注入主会话的卡片正文有 8000 字符上限，超了会写「内容过长已截断」）：

| 入口 | 谁能用 | 说明 |
|---|---|---|
| `/qq log <peer> [条数]` | 人（TUI） | 打印最近 N 条转录（含头部：完整转录文件路径；单条 >2000 字符按条截断并提示看文件） |
| `qq log`（工具动作） | 模型 | 同一份渲染（`formatTranscriptDigest`），条数参数 `limit`；群聊未 @ 的旁听消息也在转录里，附件/群文件带下载 URL |
| `omp render <转录文件> --plain` | 人（终端） | **今天就能看**：把 peer 的 jsonl 丢进宿主自己的转录渲染管线（`omp render`，同一套组件） |

Agent Hub 里**没有** QQ 行：QQ 会话不注册进 AgentRegistry（§2），这也是为什么「看消息」必须有自己的入口。

转录文件（`<QQBOT_STATE_DIR>/qqbot-transcripts/<peer-id>.jsonl`，宿主会话 jsonl 格式）：

- 记的是**原文**（含群聊他人发言），仅本机可见；单文件超 4 MB 自动轮转（保留尾部 512 KB 的完整行），`tail` 只读文件尾 256 KB。
- peer 被 LRU 淘汰或 `forget` 后文件**保留**（历史不因目录淘汰而消失；想清就删该目录）。
- POSIX 上目录按 `0700`、文件按 `0600` 创建；文件名由 peerId 派生（有损映射，真实 openid 不会撞）。
- 记录口径：白名单内非空的入站原文（正文＋引用＋附件下载 URL；含被命令层拦下、被静音的、以及群聊未 @ 的旁听消息）＋ 我们发出的每条出站——渠道收发的全量账，不是「模型看过什么」。外群/空消息不记。

**群消息全量旁听 + 仅 @ 投递**（群文件下载的场景）：

1. 平台侧：需要的是**消息接收范围**，不是主动推送开关。手机 QQ 群里点机器人头像进资料页 → 右上角设置 →把「机器人可获取的群聊消息范围」设为「获取群内全部消息」（对应 `bot_state.recv_msg_setting=all`，平台随后下发 `GROUP_MESSAGE_CREATE`）。「允许主动发消息」（`allow_proactive_msg`）是另一个设置，只管机器人主动推送、不决定能否收到未 @ 消息；开了它只对没有被动 `msg_id` 的出站有帮助。SDK 默认 intents 已包含 `GROUP_AND_C2C_EVENT`（`1<<25`），扩展不改配置。未开全量接收时平台仍只推 `GROUP_AT_MESSAGE_CREATE`（只含 @ 消息）。
2. 扩展侧：`requireMention: true`（默认）下，白名单内未 @ 机器人的群消息只写转录（结果 `observed`：不投递、不起模型回合、不走斜杠命令、不更新 peer 的 `lastMsgId`）；@ 机器人的消息照常投递。`requireMention: false` 时所有白名单群消息都投递。
3. 模型侧：`qq log {"action":"log","peer":"qq-group-…","limit":20}`（或人用 `/qq log`）读转录；群文件条目是 `[文件 文件名]` 加一行下载 URL，按 URL 取回文件即可。

QQ 侧斜杠命令（客户端拦截）：`/help`、`/status`、`/list`、`/alias`、`/ping`、`/usage`、`/compact`、`/stop`、`/quiet on|off`；支持 `/命令?` 查用法；未认识的 `/xxx` 当普通消息交给模型（不静默吞）。

## 5. QQ 平台的能力边界（官方文档口径）

| 能力 | 结论 |
|---|---|
| 斜杠命令 | 平台提供**指令面板**：管理端配置（≤24 条）或 **REST `POST /v2/panels`**（10 QPM，每机器人 ≤20 面板、每面板 ≤20 项、`name` ≤14 字符、`desc` ≤30；c2c/group 支持 `target_type=specific` + `user_openids`/`group_openids`）。**但用户点选后下发的仍是普通文本**，匹配与执行必须自己在客户端做（openclaw 插件原话：intercepted before reaching the AI queue） |
| 历史消息查询 | **不支持**。群/单聊只有 `POST /v2/{groups,users}/…/messages`（发送）与 `DELETE`（撤回）；要上下文只能自己缓存（宿主的 `historyBuffer`/`quoteRef` 同理） |
| 被动回复窗口 | 单聊 **60 分钟 / 同一 msg_id 最多 4 次**；群聊 **5 分钟 / 最多 5 次**；相同 `msg_id+msg_seq` 重复发送会失败 |
| 主动消息 | 可发但有限频；用户可在客户端关闭；单聊另有 `is_wakeup` 互动召回（每周期 1 条） |
| 群消息范围 | 默认只推 @了机器人 的 `GROUP_AT_MESSAGE_CREATE`；开启「接收所有消息」后推全量 `GROUP_MESSAGE_CREATE`（字段与 `GROUP_AT_MESSAGE_CREATE` 相同，intent 同为 `1<<25`，见 §4 群消息全量旁听） |
| 输入态 | 仅私聊可用（`msg_type=6`），窗口约 60s |
| 撤回 | 发送后 2 分钟内 |

超长回复按 `REPLY_BUDGET`（私聊 4 / 群聊 5 条）截断并记 warn。

指令面板是**只创建不更新**的（`POST /v2/panels` 幂等按 `remark` 查重）：命令改名后已注册的面板里仍是旧条目，需要先在管理端删掉旧面板再 `/qq panel`。

## 6. 六个「平台/宿主限制 → 设计决定」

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

模型对聊天场景的惯例是把答案写在自己的输出里，而宿主对**主 agent 不做任何代发**（`pi.sendMessage` 只是把入站消息放进上下文）→ 一轮跑完、QQ 那边什么都没收到，模型却以为答了。渠道越像「peer」，这种错觉越容易发生；这也是不接 IRC 的另一个理由——IRC 路径天然让模型以为「回一条消息」是写正文。

`src/reply-guard.ts`：入站投给模型时登记「对方在等回复」，任何出站（`qq` 工具 send / 命令回复 / `/qq send`）清掉标记；`agent_end` 时按 `replyFallback` 兜底。何时算「这轮结束」见 `shouldRunReplyFallback`：`willContinue !== true` 是终态；`willContinue + awaitingAsyncWork` 是**等后台任务（bg job）的 yield**（agent 已交回控制权，可能很久都不会再醒）——同样兜底，否则对方只能干等；只有 agent 自己排好后续（重试/压缩/todo 提醒/排队 steer，`willContinue` 且无 `awaitingAsyncWork`）才跳过：

| 模式 | 行为 |
|---|---|
| `remind`（默认） | 注入一条 aside 提醒（`qq:reply-reminder`）——这里**故意不用入站的 `steer`**：提醒发生在 `agent_end`（一轮已经结束，没有可打断的 run），`aside` 在空闲会话上照样起一轮，没必要再抢一次；**同一个入站只提醒一次**，避免与模型 ping-pong |
| `relay` | 直接把该轮最后一段助手正文发给对方（与宿主对子 agent 的 wake-relay 同构），对方永远不至于收不到话；**等 bg job 的 yield 不代发**——那时的正文多半只是「我先跑一下」，代发会清掉待回复标记，让任务结束后的真答案永远发不出去 |
| `off` | 只记日志 |

e2e 怎么钉住它（`test/e2e-reply-fallback.ts`）：把兜底设成最敏感的 `relay`，断言一轮结束对方**恰好**收到一条——工具发过就清掉了守门标记（兜底不动），没发则由兜底代发（不重复、也不落空）。注意 `--tools=read` / `--no-tools` 只收窄**内建**工具，扩展注册的 `qq` 照旧可调用（`resolveBuiltinToolPlan` 只处理内建名单），所以「去掉发送工具、逼出兜底」这条路对渠道扩展不成立，别再按旧口径读这条测试。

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

### 6.5 合成转录的格式契约（`omp render` 能读）

转录文件是**宿主会话文件格式**，这样 `omp render <文件> --plain` 就能直接用它自己的渲染管线读（同一套组件，不用另写查看器）。两个必须遵守的契约：

1. **首行必须是合法 header**（`{"type":"session","version":3,"id":…}`）：`loadWithKnownSize` 对 header 非法的文件会把 entries 当空。
2. **assistant 条目的 `usage` 必须存在且字段齐全**（实测两种崩溃）：宿主转录渲染管线对 `usage` 形状很挑——
**① 省略 `usage`**：Hub 视图在 `chat-transcript-builder.ts:428` 读 `message.usage.cacheRead` 抛错
（`omp render` 因为消息先被归一化而侥幸能跑，两条路行为不一致）；
**② `usage` 存在但缺 `cost`**：两条路都在 `usage-row.ts:74` 读 `usage.cost.total` 抛
`TypeError: undefined is not an object`，视图整个起不来。
所以 `src/transcript.ts` 写 assistant 条目时带一份**零成本且字段全**的 `usage`（渠道正文没有 token 计费口径）。

**Agent Hub 里看不到 QQ 会话**：会话不注册进 AgentRegistry，Hub 的 roster 自然没有它（这是刻意的——见开头「刻意不接 IRC」）。看消息走 §4 的两个入口，真 TUI 断言在 `test/e2e-log.ts`。

### 6.6 入站幂等：平台会重推同一条消息

QQ 不保证 at-most-once：网络重试、重连重叠、断线后成批补投，都会让同一条消息第二次到达（SDK `USAGE.md` 原话：「机器人重连可能造成同一条消息重复回调，业务侧自己做幂等」）。SDK 自带的 `messageFilter()` 只按 `messageId` 在 **5s / 最近 1000 条**的窗口里去重，而重放可以几小时后成批到达——实测里 1001 条之后连 5s 前的 id 也会被淘汰，那道拦不住。

所以渠道层自己记一份幂等表（`src/inbound-dedupe.ts`），键取两样、命中任一即丢：

| 键 | 命中场景 |
|---|---|
| `messageId` | 同一条消息重推，id 不变 |
| `scope\|targetId\|senderId\|timestamp\|正文哈希` | 重投换了新 id 也能认出来；同发送者、同一秒、同正文的两条本来就该合并 |

- 保留 **24 小时 / 最多 4096 条**：重放按小时计，不是按秒计；
- 只在**进程内**（runtime 是进程级的，`/qq connect` 重连不清表）。重启不保留——但重启后 SDK 不做 RESUME（没开 `sessionPersistence`），平台也不会重放；
- 丢弃发生在**准入策略之后、peer 登记/转录/命令拦截之前**：重复消息不进上下文、不重复执行 `/xxx`、不重复登记待回复。

回归：`test/inbound-dedupe.test.ts`（键语义/TTL/容量）、`test/channel.test.ts`（重复入站只投递一次）、`test/e2e-dedup.ts`（同一个 `messageId` 两份入站 → 恰好一次 `qq:incoming`、恰好一条回复）。

## 7. 审批与阻塞（与 QQ 的边界）

| 路径 | 宿主行为 | 出处 |
|---|---|---|
| 工具审批，无 UI | **fail-closed**：`tool_approval_resolved(false, "no interactive UI available")` + 报错给三条出路 | `wrapper.ts:365-380` |
| 工具审批，有 UI 但没人按 | 一直等（审批对话框**没有超时**） | `wrapper.ts:401` |
| `ask` | `ask.timeout` 默认 **0（禁用）**，可设 15/30/…s 到点自动选推荐项；plan mode 强制禁用；无 UI 时连 `ask` 工具都不注册 | `settings.ts:1118`、`ask.ts:577,696` |

结论与设计约束：**审批人唯一**（谁持有会话 UI 谁批，QQ 只做 ingress，绝不做 approver）；`tool_approval_requested/_resolved` 对扩展只是**观察事件**，没有答复通道。渠道侧的控制面因此收成三条，边界逐条写清（别按「QQ 侧命令都是安全的」读）：

| 控制面 | 实际边界 |
|---|---|
| 写类工具 | `qq` 工具保持 `approval:"write"`；审批人只有会话 UI 持有者（无 UI 时宿主 fail-closed） |
| QQ 侧斜杠命令 | **私聊默认不限**：`/help`、`/status`、`/list`、`/ping`、`/usage` 只读，而 `/stop`（打断你正在跑的一轮）、`/compact`（压缩你的上下文）、`/quiet`（静音本会话）、`/alias`（改别名）**有副作用**。谁能给机器人发私聊，谁就能用这四条 → 要收窄就填 `commands.allowFrom`；群聊默认整层关闭（`commands.inGroups=false`） |
| 命令转发 | `commands.forward` 默认空；其中**渠道保留名 `qq` 一律拒绝转发**（外部渠道不得触达渠道管理面，见 §9） |

参考实现：robomp（omp 自带 GitHub bot，`python/robomp/`）跑 `omp --mode rpc`，客户端 `auto_handle_ui_requests()` 把 confirm 默认判 False、select/input/editor 直接 cancel，再用任务硬超时（默认 2400s）兜底——**无人应答一律收敛，不挂起**。

## 8. 验证

`bun test`（157 项）：准入策略（含旁听 `record` 与投递 `accept` 分离）、会话目录（登记/淘汰/别名/持久化自洽、`describePeer` 显示前净化、旁听登记不污染 `lastMsgId`）、正文格式化（含回复指引与截断顺序、转录原文与附件 URL）、斜杠命令路由（含渠道保留名 `qq` 拒绝转发）、`/qq` 参数切分（verb + 原样余量、引用候选与「最短命中」、多行正文不被压平）、单实例锁（含只读 `peekBotLock`、`mkdir`→`meta` 创建窗口与 `touch` 刷新目录心跳）、reply guard、状态栏文案、配置加载（文件/环境变量优先级、`QQBOT_CONFIG_PATH`）、渠道出网预算（含「transport 永不 resolve 也不挂死」的回归）、入站注入面（`sendMessage` 参数形状 + 净化）、渠道入站编排（未 @ 群消息只旁听不投递、@ 才投递、requireMention 开关）、转录格式与终端净化。

`bun run e2e` 九段（真实 omp 进程 + 模型，走 `mock` 传输层落盘收发，不需要 QQ 凭据）：

| 脚本 | 断言 |
|---|---|
| `test/e2e-mock.ts` | QQ 消息 → `qq:incoming` 注入 → 模型调 `qq` 工具 `send` → outbox 收到正文（带被动回复 `msg_id`） |
| `test/e2e-slash.ts` | `/help` 就地回复，且**没有模型轮次**、没有上下文注入 |
| `test/e2e-single-instance.ts` | 两个进程一条入站 → 恰好一条回复、恰好一个进程起轮次 |
| `test/e2e-reply-fallback.ts` | 回复路径互斥：`replyFallback=relay` 下，一轮结束对方**恰好**收到一条（工具发了就清掉守门标记、没发则由兜底代发，不重复也不落空） |
| `test/e2e-tool.ts` | `qq` 工具 `status`/`list`/`log` 可用；peer 跨进程从磁盘恢复；`log` 返回转录原文 |
| `test/e2e-send.ts` | 宿主侧 `/qq send <peer> <正文>`（17 断言）：RPC `prompt` 派发、**零模型轮次**（`prompt_result.agentInvoked=false` + 5s 内无 `agent_start`）、outbox 收到正文且带被动回复 `msg_id`、那条出站也写进 peer 转录、多行正文原样（换行/连续空格/行首缩进）、含空格的别名能设也能当引用、缺正文与找不到 peer 都回绝且不发任何东西 |
| `test/e2e-tui.ts` | **真 TUI**（PTY + `OMP_TUI_DEBUG` 命名管道驱动输入、读绘制窗口）：状态栏四种状态、入站后会话数实时 +1、非持有者被拒、A 断开后 B 靠轮询发现并接手且恢复出 peer 表 |
| `test/e2e-log.ts` | **真 TUI**：`/ping` 只登记会话；8300+ 字符的长消息**转录里是完整原文**而主会话卡片写着「内容过长已截断」；`/qq log`、`/qq help`、`/qq list` 的真实输出。`QQBOT_E2E_OMP=<cli.ts>` 可指向源码 checkout 的宿主 |
| `test/e2e-sdk-guard.ts` | 真实 `websocket` 路径 + 假凭据：40s 内**没有** `handler timed out` / `extension_error` 帧，状态栏从「连接中」收敛到「连接失败」，失败原因进日志，且失败后放掉单实例锁；另跑一个**完全没配凭据**的会话：照常启动、不占锁、不写 peer 表 |

`test/e2e-tui.ts` 用 `QQBOT_STATE_DIR` 指向临时目录，不污染真实 `agentDir`。

## 9. 已知限制

- 未接的场景：QQ 频道（guild）/频道私信、Webhook 传输（配置位已留）、定时主动推送、内联键盘按钮与审批（omp 有自己的审批流，不做双份）。
- 入站投递是 fire-and-forget：宿主的 `sendMessage` 不返回「是否真的起了一轮」，扩展侧也没有失败回调——投出去就算投出去（旧版为 IRC 的 `deliverIrcMessage` 返回值维护过一条「暂存待投」队列，已随 IRC 一起去掉）。
- **真实 QQ 网关路径（`transport: websocket`）尚未用真实凭据验证**；SDK 调用面按官方文档与 SDK 类型实现，行为未在真机确认。指令面板注册同理（REST 形状已按官方文档实现，未真机跑过）。
- 内建 TUI 命令无法转发（§6.2），`commands.forward` 默认空；其中**渠道保留名 `qq` 一律不转发**（`src/commands.ts` 的 `RESERVED_FORWARD_NAMES`，启动时对配错的项 warn 一次）。不设这条的话，`pi.getCommands()` 会把扩展自己的 `qq` 当宿主命令，于是 `forward: ["qq"]` 等于把渠道管理口令交给外部渠道：`/qq send <别的 peer> 正文`（跨会话外发）、`/qq disconnect`（掐渠道）、`/qq allow <自己>`（自我授权）。
- `qq` 工具的 `media` 按调用方给的 `path` 发文件，**不做目录白名单**（有意取舍：媒体常在任意位置；工具有 `approval:"write"`，运维者可拒）。风险面是「入站消息提示注入 → 模型把任意本地文件发到对面」；要收窄就在 `src/tool.ts` 加允许根目录校验（resolve 符号链接后必须落在 cwd/agentDir/临时目录内、常规文件、带大小上限）。
- 入站**不限流**（有意取舍）：QQ 平台侧对主动消息有限频，但入站刷屏没有本地闸门，而每条入站都以 `steer` 注入 —— 因此刷屏会反复打断当前一轮。要防护就加每 peer 令牌桶（`src/policy.ts` 或 `QqChannel.handleInbound`）。
- 落盘的个人数据：`<stateDir>/qqbot-peers.json`（openid、别名、最近入站消息 id）与 `<stateDir>/qqbot-transcripts/*.jsonl`（**完整聊天原文**，含群里其他人的发言）。保留策略：peer 表按 `peerLimit`（默认 200，按最近活跃淘汰）；每份转录 4MB 轮转成「最后 512KB 的滚动窗口」，**没有 TTL**。POSIX 下状态目录 0700 / 文件 0600（Windows 忽略 mode，等于当前用户 ACL）。删除路径目前只有手工：`/qq disconnect` 之后删这两个路径（peer 表删掉＝失去 id/别名与被动回复凭据，不影响 QQ 平台侧数据）。
- 输入态保活靠 `ctx.setInterval`（裸定时器抛错会拆会话，已避开）。

## 10. 文件结构

```
index.ts                扩展入口：装配、生命周期、/qq 命令、reply fallback 接线
src/config.ts           qqbot.json + env 配置
src/types.ts            内部数据契约（与 SDK/宿主解耦）
src/peer-id.ts          会话 id 编解码（工具/命令/文件名的稳定句柄）
src/peers.ts            会话目录（内存表 + 落盘快照；不碰 AgentRegistry）
src/bridge.ts           入站 → 主会话 pi.sendMessage（唯一的宿主注入面）
src/channel.ts          渠道编排：准入 → 拦截 → 注入；出站发送
src/commands.ts         QQ 侧斜杠命令路由（含 /usage、/compact 原生代理）
src/reply-guard.ts      「一轮结束仍没回复」的兜底策略
src/panels.ts           REST /v2/panels 指令面板（幂等）
src/inbound-text.ts     入站正文（署名/引用/附件/群上下文 + 回复指引）
src/policy.ts           准入策略（纯函数）
src/command-args.ts     `/qq` 参数切分（verb + 原样余量、引用候选）
src/status.ts           状态栏文案（纯函数）+ 写入那一格
src/timeout.ts          出网调用预算（withTimeout / DEFAULT_CHANNEL_TIMEOUTS）
src/tool.ts             qq 工具
src/lock.ts             单实例锁（acquire / 只读 peek）
src/transports/sdk.ts   真实 QQ 网关（官方 SDK + 中间件链）
src/transports/mock.ts  文件落盘传输层（e2e/离线联调）
test/                   157 项单测 + 九段 e2e（真 TUI、完整消息、真实 sdk 路径守卫）
```
