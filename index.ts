/**
 * omp 扩展入口：把 QQ 私聊/群聊接成一条独立的渠道。
 *
 * 装配顺序（凭据/依赖都在这里注入，核心模块不碰宿主）：
 *   config → PeerDirectory(会话目录) → transport(SDK 或 mock) → QqChannel
 *
 * 与宿主之间只有两个面：
 *   入站：`pi.sendMessage(..., { deliverAs: "steer", triggerTurn: true })`（src/bridge.ts）
 *   出站：`qq` 工具与 `/qq send` 命令（QQ 会话不是 omp 子会话，不注册进 AgentRegistry）
 *
 * 生命周期：主会话 session_start 启动，session_shutdown 停止并落盘 peer 列表；
 * 子会话（task/`/tan`）不重复启动——QQ 机器人是进程级单例。
 *
 * 配置见 README；最小可用：env QQBOT_APP_ID / QQBOT_APP_SECRET。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createHostSink, type InboundInjector } from "./src/bridge";
import { QqChannel } from "./src/channel";
import { pickReference, referenceCandidates, splitVerb } from "./src/command-args";
import { parseSlash, SlashRouter } from "./src/commands";
import { loadConfig, type QqBotConfig } from "./src/config";
import { acquireBotLock, peekBotLock, type BotLock } from "./src/lock";
import type { QqLogger } from "./src/log";
import { describePeer, PeerDirectory, type PeerRecord } from "./src/peers";
import type { QqTimers } from "./src/channel";
import { ensureCommandPanel, type PanelInstallResult } from "./src/panels";
import { DEFAULT_CHANNEL_TIMEOUTS, withTimeout } from "./src/timeout";
import { formatTranscriptDigest, PeerTranscripts } from "./src/transcript";
import { encodePeerId } from "./src/peer-id";
import {
	lastAssistantText,
	ReplyGuard,
	runReplyFallback,
	shouldRunReplyFallback,
	type ReplyFallbackRunOptions,
} from "./src/reply-guard";
import { stripControl } from "./src/sanitize";
import { applyQqStatus, QQ_STATUS_KEY, type StatusUiHost } from "./src/status";
import { defineQqTool, type QqToolDeps } from "./src/tool";
import { MockTransport } from "./src/transports/mock";
import { SdkTransport } from "./src/transports/sdk";
import type { InboundEvent, QqTransport } from "./src/types";

const PEER_FILENAME = "qqbot-peers.json";

/** `/qq help` 的输出（人看的：每个 verb 一行）。 */
const QQ_HELP = [
	"/qq 子命令：",
	"- status：连接/传输层/会话数 + 单实例锁归属（默认）",
	"- connect / disconnect：本会话接管或交出 QQ 渠道",
	"- list：已知 QQ 会话（id / 别名 / 最近活跃；工具里同名 action）",
	"- log <peer> [条数]：最近的完整消息记录",
	"- send <peer> <正文>：以宿主身份发一条文本（正文保留换行/缩进；daemon/运维用，模型侧用 qq 工具）",
	"- alias <peer> <名字>：给会话起人话名",
	"- allow <peer|openid|clear>：谁能用 QQ 侧命令",
	"- panel：注册/复用 QQ 指令面板",
	"- restart：重连网关（不重读配置）",
].join("\n");

interface QqRuntime {
	config: QqBotConfig;
	notes: string[];
	peers: PeerDirectory;
	channel: QqChannel;
	logger: QqLogger;
	peerFile: string;
	/** 单实例锁文件（目录）路径。 */
	lockFile: string;
	/** 当前进程的锁；未持有时只旁观，不连网关、不落盘 peer。 */
	lock?: BotLock;
	heartbeat?: Timer;
	/** REST API 注册/复用指令面板（幂等）。 */
	installPanel(): Promise<PanelInstallResult>;
	/** 「一轮结束但对方什么都没收到」的兜底状态。 */
	guard: ReplyGuard;
	/** 状态栏那一格（会话 UI；非 TUI 模式是 no-op）。 */
	ui: StatusUiHost;
	/** 非持有者用来看「锁是否已空出来」的低频轮询。 */
	statusTimer?: Timer;
	/** 宿主托管定时器（captured at session_start）。 */
	timers: QqTimers;
	/**
	 * 入站注入面。扩展工厂会被每个会话重新绑定（进程级单例只保留第一份 runtime），
	 * 所以这里存的是**可变**对象：每次主会话 session_start 换代成当前的 `pi`。
	 */
	inject: InboundInjector;
	/** 每个 peer 的 jsonl 转录（`/qq log` 与 Hub 的转录视图共用）。 */
	transcripts: PeerTranscripts;
	/** 最近一次启动/连接失败；状态栏优先展示，成功后清空。 */
	failed?: string;
	started: boolean;
}

/** 进程级单例：扩展工厂会被每个会话重新绑定，QQ 连接只能有一份。 */
let runtime: QqRuntime | undefined;

/** 主会话上本扩展会用到的控制面（其余通过 ctx / 工具走）。 */
interface HostControlSession {
	isStreaming?: boolean;
	abort?(options?: { reason?: string }): void;
	prompt?(text: string): Promise<boolean>;
	compact?(instructions?: string, options?: unknown): Promise<unknown>;
	getContextUsage?(): unknown;
}

/**
 * 主会话 registry 的结构子集：只要 `get(主会话 id).session`。
 * 真实 `AgentRegistry` 天然满足它（`session` 声明为 `AgentSession | null`，
 * 赋值给 `unknown` 无需断言），session 的成员再由 hostSession() 逐项收窄。
 */
interface MainSessionRegistry {
	get(id: string): { session?: unknown } | undefined;
}

function writePeers(target: QqRuntime, snapshot: unknown): void {
	try {
		// POSIX：0600（表里是 openid，属个人信息）；Windows 忽略 mode。
		writeFileSync(target.peerFile, JSON.stringify(snapshot, null, "\t"), { encoding: "utf8", mode: 0o600 });
	} catch (error) {
		target.logger.warn("QQ peer 列表落盘失败", { error: error instanceof Error ? error.message : String(error) });
	}
}

function restorePeers(target: QqRuntime): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(target.peerFile, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			target.logger.warn("QQ peer 列表读取失败", { error: error instanceof Error ? error.message : String(error) });
		}
		return;
	}
	const count = target.peers.restore(parsed);
	if (count > 0) target.logger.info("已恢复 QQ peer", { count });
}

function ensureRuntime(pi: ExtensionAPI, ctx: ExtensionContext): QqRuntime {
	if (runtime) return runtime;
	const notes: string[] = [];
	const { config } = loadConfig(pi.pi.getAgentDir(), { notes });
	const logger: QqLogger = pi.logger;
	// QQ 会话不注册进 registry（见 src/peers.ts 顶部）。这里只用它的一格：
	// 主会话对象，供 `/stop`/`/compact`/`/usage` 做原生代理；其它成员由 hostSession() 结构收窄。
	const registry: MainSessionRegistry = pi.pi.AgentRegistry.global();
	const mainAgentId = pi.pi.MAIN_AGENT_ID;
	// 状态目录默认就是 agentDir；QQBOT_STATE_DIR 可指到别处（多份实例/测试隔离）。
	const peerFile = path.join(config.stateDir, PEER_FILENAME);
	const lockFile = path.join(config.stateDir, "qqbot.lock");
	try {
		mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
	} catch (error) {
		logger.warn(`QQ 状态目录不可用：${config.stateDir}`, {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	// 锁不在构造时抢：没配凭据的会话不该占着位置、也不该碰真实状态目录里任何文件。
	// 真正要连的时候（connectQq → ensureOwnership）才抢。
	const ui: StatusUiHost = ctx.ui;

	let channel: QqChannel | undefined;
	/** 入站注入口（见 QqRuntime.inject 的注释）：对象不变，方法每次 session_start 换代。 */
	const inject: InboundInjector = { sendMessage: (message, options) => pi.sendMessage(message, options) };
	// 每个 peer 一份 jsonl 转录：`/qq log`（人）与 `qq log`（模型）都读它，正文不截断。
	const transcripts = new PeerTranscripts(path.join(config.stateDir, "qqbot-transcripts"), logger);
	const peers = new PeerDirectory({
		limit: config.peerLimit,
		onChange: () => {
			// 非持有者不写 peer 文件：两个进程同时写会互相覆盖。
			if (runtime?.lock?.owned) writePeers(runtime, runtime.peers.serialize());
			// 状态栏上的「N 会话」跟着 peer 表实时走（新会话/别名/清理都会触发）。
			if (runtime) updateStatus(ui, runtime);
		},
	});

	/** 结构性收窄 registry 里的 session（字段声明为 unknown），只暴露用到的三个成员。 */
	const hostSession = (): HostControlSession | undefined => {
		const session = registry.get(mainAgentId)?.session;
		if (!session || typeof session !== "object") return undefined;
		const control: HostControlSession = {};
		if ("isStreaming" in session && typeof session.isStreaming === "boolean") control.isStreaming = session.isStreaming;
		if ("abort" in session && typeof session.abort === "function") control.abort = session.abort.bind(session);
		if ("prompt" in session && typeof session.prompt === "function") control.prompt = session.prompt.bind(session);
		if ("compact" in session && typeof session.compact === "function") control.compact = session.compact.bind(session);
		if ("getContextUsage" in session && typeof session.getContextUsage === "function") {
			control.getContextUsage = session.getContextUsage.bind(session);
		}
		return control;
	};

	/** 把宿主的 ContextUsage（`{tokens, contextWindow, percent}`）收窄成本扩展的形状。 */
	const readContextUsage = (): { tokens: number; contextWindow: number; percent: number } | undefined => {
		const raw = hostSession()?.getContextUsage?.();
		if (!raw || typeof raw !== "object") return undefined;
		if (!("tokens" in raw) || typeof raw.tokens !== "number") return undefined;
		if (!("contextWindow" in raw) || typeof raw.contextWindow !== "number") return undefined;
		if (!("percent" in raw) || typeof raw.percent !== "number") return undefined;
		return { tokens: raw.tokens, contextWindow: raw.contextWindow, percent: raw.percent };
	};

	/** 被 /quiet on 静音的会话：入站消息不注入模型（仍登记 peer 与 lastMsgId）。 */
	const mutedPeers = new Set<string>();
	const guard = new ReplyGuard();
	const router = new SlashRouter({
		config,
		peers,
		logger,
		status: () => {
			if (!channel) throw new Error("QQ 渠道未启动");
			return channel.status();
		},
		abort: () => hostSession()?.abort?.({ reason: "QQ /stop" }),
		isBusy: () => hostSession()?.isStreaming === true,
		isMuted: peerId => mutedPeers.has(peerId),
		setMuted: (peerId, muted) => {
			if (muted) mutedPeers.add(peerId);
			else mutedPeers.delete(peerId);
		},
		forwardCommand: async text => {
			const name = parseSlash(text)?.name;
			if (!name) return false;
			// 先确认宿主确实有这个命令（omp 命令太多，只有白名单 + 存在才转发）。
			if (!pi.getCommands().some(command => command.name.toLowerCase() === name)) return false;
			const session = hostSession();
			if (!session?.prompt) return false;
			await session.prompt(text);
			return true;
		},
		compact: async () => {
			const session = hostSession();
			if (!session?.compact) throw new Error("宿主会话不支持压缩");
			await session.compact();
		},
		contextUsage: readContextUsage,
	});

	const onInbound = async (event: InboundEvent): Promise<void> => {
		if (!channel) return;
		const outcome = await channel.handleInbound(event);
		logger.debug?.("QQ 入站处理完成", { outcome, scope: event.scope });
		// 投给模型了，就登记「对方在等回复」；命令类入站由命令自己回。
		if (outcome === "delivered") {
			guard.markAwaitingReply(encodePeerId(event.scope, event.targetId), event.messageId);
			if (runtime) updateStatus(ui, runtime);
		}
	};
	/** 用 REST API 注册/复用 QQ 指令面板（幂等：按 remark 查重）。 */
	const installPanel = async (): Promise<PanelInstallResult> => {
		const api = channel?.panelApi;
		if (!api) throw new Error("QQ 网关未连接（指令面板需要已启动的连接）");
		// REST 调用也要有界：命令 handler 同样受宿主 30s 硬超时约束。
		return withTimeout(
			ensureCommandPanel({ api, scope: "c2c", commands: router.panelItems(), logger }),
			DEFAULT_CHANNEL_TIMEOUTS.api,
			"注册 QQ 指令面板",
		);
	};
	const intercept = async (event: InboundEvent, peer: PeerRecord): Promise<boolean> => {
		if (mutedPeers.has(peer.id)) {
			logger.debug?.("QQ 会话已静音，消息未注入", { peer: peer.id });
			return true;
		}
		const activeChannel = channel;
		if (!activeChannel) return false;
		const handled = await router.handle(event, peer, text => activeChannel.sendText(peer, text));
		return handled !== "ignored";
	};
	const timers: QqTimers = {
		setInterval: (fn, ms) => ctx.setInterval(fn, ms),
		clearInterval: handle => ctx.clearTimer(handle),
	};
	const transport: QqTransport =
		config.transport === "mock"
			? new MockTransport({
					dir: config.mockDir ?? path.join(pi.pi.getAgentDir(), "qqbot-mock"),
					logger,
					onInbound,
					setInterval: timers.setInterval,
					clearInterval: timers.clearInterval,
				})
			: new SdkTransport({ config, logger, onInbound });
	channel = new QqChannel({
		config,
		transport,
		peers,
		// 入站投递与宿主 handler 无关（fire-and-forget），但注入口要跟着当前会话换代。
		deliver: createHostSink({ inject, logger }),
		logger,
		timers,
		intercept,
		transcript: transcripts,
		onOutbound: peerId => guard.clear(peerId),
	});
	const created: QqRuntime = {
		config,
		notes,
		peers,
		channel,
		logger,
		peerFile,
		lockFile,
		installPanel,
		guard,
		ui,
		timers,
		inject,
		transcripts,
		started: false,
	};
	describeOwnership(created);
	runtime = created;
	// 没连上的会话不会自己知道锁被放开了：低频轮询，让状态栏始终说真话。
	created.statusTimer = ctx.setInterval(() => {
		if (!created.started) updateStatus(ui, created);
	}, 10_000);
	return created;
}

/** 未持有时补一条可读说明（重复调用不重复追加）。 */
function describeOwnership(target: QqRuntime): void {
	const note =
		target.lock === undefined
			? "未持有单实例锁（本会话不连接 QQ 网关）"
			: target.lock.owned
				? "单实例锁：本进程持有（QQBOT_FORCE=1 可被其它进程接管）"
				: `QQ 渠道被其它 omp 进程占用（pid ${target.lock.holder?.pid ?? "?"}${
						target.lock.holder?.host ? `@${target.lock.holder.host}` : ""
					}），本进程不连接网关；QQBOT_FORCE=1 可强行接管`;
	const owned = ["单实例锁：", "未持有单实例锁", "QQ 渠道被其它 omp 进程占用"];
	target.notes = target.notes.filter(entry => !owned.some(prefix => entry.startsWith(prefix)));
	target.notes.push(note);
}

/** 拿到（或重试拿到）单实例锁；本进程已持有时直接返回 true。 */
function ensureOwnership(target: QqRuntime): boolean {
	if (target.lock?.owned) return true;
	target.lock = acquireBotLock({
		file: target.lockFile,
		logger: target.logger,
		force: process.env.QQBOT_FORCE === "1",
	});
	describeOwnership(target);
	return target.lock.owned;
}

/** sdk 传输层缺凭据时连不上：这时别抢锁，否则挡住能连通的那个会话。 */
function unconfiguredReason(target: QqRuntime): string | undefined {
	if (target.config.transport === "mock" || target.config.configured) return undefined;
	return "未配置 AppID/AppSecret：写 <agentDir>/qqbot.json 或设 QQBOT_APP_ID/QQBOT_APP_SECRET，再重开 omp";
}

/** 每个会话的状态栏都要能一眼看出「我连没连 QQ」。 */
function updateStatus(ui: StatusUiHost, target: QqRuntime): void {
	// 没连着的时候现查一次锁：持有者随时可能 /qq disconnect 或退出，状态栏不能说旧话。
	const owned = target.lock?.owned === true;
	const holder = owned || target.started ? undefined : peekBotLock({ file: target.lockFile });
	const status = target.channel.status();
	applyQqStatus(ui, {
		configured: target.config.configured,
		transport: target.config.transport === "mock" ? "mock" : "sdk",
		started: target.started,
		ready: status.connected,
		failed: target.failed !== undefined,
		owned,
		...(holder ? { holderPid: holder.pid } : {}),
		peers: target.peers.list().length,
	});
}

/** 接管 QQ 渠道（抢锁 → 恢复 peer → 起传输层）。occupier 时返回说明而不是抛错。 */
async function connectQq(target: QqRuntime): Promise<string> {
	if (target.started) {
		return `本会话已在收 QQ 消息（transport=${target.config.transport}，peer=${target.peers.list().length}）`;
	}
	const blocker = unconfiguredReason(target);
	if (blocker) return blocker;
	if (!ensureOwnership(target)) {
		const holder = target.lock?.holder;
		return `QQ 渠道被其它 omp 进程占用（pid ${holder?.pid ?? "?"}）；让对方会话执行 /qq disconnect，或用 QQBOT_FORCE=1 启动`;
	}
	target.started = true;
	restorePeers(target);
	target.heartbeat ??= target.timers.setInterval(() => target.lock?.touch(), 20_000);
	try {
		await target.channel.start();
	} catch (error) {
		target.started = false;
		target.failed = error instanceof Error ? error.message : String(error);
		// 起不来就别占着锁（凭据填错、平台拒绝升级连接……），否则能连通的那个会话被挡在外面。
		if (target.heartbeat !== undefined) {
			target.timers.clearInterval(target.heartbeat);
			target.heartbeat = undefined;
		}
		target.lock?.release();
		target.lock = undefined;
		describeOwnership(target);
		throw error;
	}
	target.failed = undefined;
	if (target.config.commands.panel) {
		try {
			const panel = await target.installPanel();
			target.logger.info(`QQ Bot: ${panel.note}`);
		} catch (error) {
			target.logger.warn("QQ 指令面板注册失败（不影响消息收发）", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return `已接管 QQ 渠道（transport=${target.config.transport}，peer=${target.peers.list().length}）`;
}

/** 断开：停传输层、留 peer 快照、放锁，让别的会话能接手。 */
async function disconnectQq(target: QqRuntime): Promise<string> {
	if (!target.started) return "本会话没有在收 QQ 消息";
	target.started = false;
	target.failed = undefined;
	if (target.heartbeat !== undefined) {
		target.timers.clearInterval(target.heartbeat);
		target.heartbeat = undefined;
	}
	try {
		await target.channel.stop();
	} catch (error) {
		target.logger.warn("QQ 渠道停止失败", { error: error instanceof Error ? error.message : String(error) });
	}
	// 先取快照再注销：别的会话接手后要能恢复出同一批 peer。
	// 只有持有者才有权限写：非持有者（凭据未配 / 别的进程在收）的 peer 目录是空的，
	// 无条件落盘会把持有者刚存下的别名与 lastMsgId 覆盖成空表。
	if (target.lock?.owned) writePeers(target, target.peers.serialize());
	target.peers.clear();
	target.lock?.release();
	target.lock = undefined;
	describeOwnership(target);
	updateStatus(target.ui, target);
	return "已断开 QQ（其它 omp 会话可用 /qq connect 接手）";
}

/**
 * 「一轮结束但对方什么都没收到」的兜底（见 src/reply-guard.ts）：
 * 决策逻辑在 reply-guard.ts，这里只负责把宿主能力接进去。
 */
async function dispatchReplyFallback(
	pi: ExtensionAPI,
	target: QqRuntime,
	replyText: string | undefined,
	options: ReplyFallbackRunOptions = {},
): Promise<void> {
	await runReplyFallback(
		{
			mode: target.config.replyFallback,
			guard: target.guard,
			logger: target.logger,
			sendText: async (peerId, text) => {
				const peer = target.peers.get(peerId);
				if (!peer) return;
				await target.channel.sendText(peer, text);
			},
			notify: content =>
				pi.sendMessage(
					{ customType: "qq:reply-reminder", content, display: true, attribution: "agent" },
					{ deliverAs: "aside", triggerTurn: true },
				),
		},
		replyText,
		options,
	);
}

/**
 * 把 `commands.allowFrom` 写回 `qqbot.json`（保留其它顶层键；不写出非法 JSON，
 * 解析失败就抛错让用户去修文件）。`commands` 下只写我们自己拥有的那五个键。
 */
function persistCommandConfig(target: QqRuntime): void {
	let raw: Record<string, unknown> = {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(target.config.configPath, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new Error(`配置文件无法解析，未写入：${target.config.configPath}`);
		}
	}
	if (parsed !== undefined) {
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error(`${target.config.configPath} 顶层不是对象，未写入`);
		}
		for (const [key, value] of Object.entries(parsed)) raw[key] = value;
	}
	const { enabled, inGroups, allowFrom, forward, panel } = target.config.commands;
	raw.commands = { enabled, inGroups, allowFrom, forward, panel };
	// 这份文件里有 appSecret（若写在文件里）与命令白名单：POSIX 下收紧到 0600。
	writeFileSync(target.config.configPath, `${JSON.stringify(raw, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
}

/** `/qq allow <peer id|openid>` / `/qq allow clear`：白名单落盘并即时生效。 */
function applyAllowedOpenid(target: QqRuntime, reference: string | undefined): string {
	const commands = target.config.commands;
	if (reference === "clear") {
		commands.allowFrom = [];
		persistCommandConfig(target);
		return "已清空命令白名单（按 commands.inGroups 与准入策略放行）";
	}
	if (!reference) {
		const current = commands.allowFrom.length > 0 ? commands.allowFrom.join("、") : "(空 = 不限)";
		return `命令白名单：${current}\n用法：/qq allow <peer id|openid>、/qq allow clear；openid 见 /qq list`;
	}
	const openid = target.peers.resolve(reference)?.targetId ?? reference;
	if (!commands.allowFrom.some(entry => entry.toLowerCase() === openid.toLowerCase())) commands.allowFrom.push(openid);
	persistCommandConfig(target);
	return `已允许 ${openid} 发命令（白名单 ${commands.allowFrom.length} 个；其它人只能当普通消息）`;
}

export default function (pi: ExtensionAPI): void {
	pi.setLabel("QQ Bot");

	const deps = (): QqToolDeps | undefined =>
		runtime
			? {
					peers: runtime.peers,
					channel: runtime.channel,
					transcripts: runtime.transcripts,
					logger: runtime.logger,
					notes: runtime.notes,
					installPanel: runtime.installPanel,
				}
			: undefined;
	pi.registerTool(defineQqTool(pi, deps));

	pi.registerCommand("qq", {
		description: "QQ 渠道：status | connect | disconnect | list | log <peer> [条数] | send <peer> <正文> | alias <peer> <名字> | allow <peer|openid|clear> | panel | restart（/qq help 看全部）",
		handler: async (args, ctx) => {
			const current = runtime;
			if (!current) {
				ctx.ui.notify("QQ 渠道未初始化（当前不是主会话）", "warning");
				return;
			}
			// 余量按**原样**交给各分支：`/qq send` 的正文是任意文本，换行/缩进不能丢
			// （宿主给的就是原样余量，见 src/command-args.ts）。
			const { verb: rawVerb, restRaw } = splitVerb(args);
			const verb = rawVerb || "status";
			const rest = restRaw ? restRaw.split(/\s+/) : [];
			// 通知里会掺进 peer 别名、平台错误文本等不可信内容，而 `ctx.ui.notify` 一路到 pi-tui 的
			// Text 组件不做转义（见 src/sanitize.ts 的 SEC-001）：统一在这里净化，别逐处记得。
			const notify = (text: string, type: "info" | "warning" | "error" = "info"): void =>
				ctx.ui.notify(stripControl(text), type);
			if (verb === "help" || verb === "?") {
				notify(QQ_HELP);
				return;
			}
			if (verb === "status") {
				const status = current.channel.status();
				notify(
					[
						`渠道：${status.running ? "运行中" : "未运行"}（transport=${status.transport}，peer=${status.peers}）`,
						`凭据：${status.configured ? status.appId : "未配置"}`,
						...current.notes,
					].join("\n"),
				);
				return;
			}
			if (verb === "list") {
				const known = current.peers.list();
				notify(
					known.length
						? [`已知 QQ 会话 ${known.length} 个：`, ...known.map(describePeer)].join("\n")
						: "还没有 QQ 会话",
				);
				return;
			}
			if (verb === "log") {
				// 人要看**完整**消息时的直接入口：注入到主会话的卡片正文有 8000 字符上限。
				// 末尾的纯数字 token 当条数，其余当作 peer 引用（别名里可以有空格）。
				const last = rest[rest.length - 1];
				const tail = last !== undefined && /^\d+$/.test(last) ? rest.slice(0, -1) : rest;
				const reference = tail.join(" ").trim();
				const known = current.peers.list();
				const peer = reference ? current.peers.resolve(reference) : known.length === 1 ? known[0] : undefined;
				if (!peer) {
					notify(
						known.length === 0
							? "还没有 QQ 会话"
							: `用法：/qq log <peer|openid|别名> [条数]\n${known.map(describePeer).join("\n")}`,
						known.length === 0 ? "info" : "warning",
					);
					return;
				}
				const limit = Math.min(50, Math.max(1, last !== undefined && /^\d+$/.test(last) ? Number(last) : 6));
				const file = current.transcripts.pathFor(peer.id);
				notify(formatTranscriptDigest(current.transcripts.tail(peer.id, limit), file));
				return;
			}
			if (verb === "send") {
				// 宿主/运维的显式发送入口：`omp --mode rpc` 里 `prompt("/qq send <peer> 正文")` 就能用，
				// 模型侧走 `qq` 工具（这条不占模型轮次）。
				// 引用允许含空格的别名：候选按长度递增逐个试，最短命中当引用，其余全是正文。
				const candidates = referenceCandidates(restRaw);
				const picked = pickReference(candidates, reference => current.peers.resolve(reference));
				if (!picked) {
					notify(
						`找不到 QQ 会话：${candidates[0]?.reference ?? "(缺参数)"}\n用法：/qq send <peer|openid|别名> <正文>`,
						"warning",
					);
					return;
				}
				const peer = picked.target;
				const body = picked.body;
				if (!body) {
					notify(`用法：/qq send ${peer.id} <正文>`, "warning");
					return;
				}
				if (!current.channel.status().running) {
					notify("QQ 渠道未运行（/qq connect）", "warning");
					return;
				}
				try {
					await current.channel.sendText(peer, body);
					notify(`已发送到 ${peer.id}（${body.length} 字符）`);
				} catch (error) {
					notify(`发送失败：${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}
			if (verb === "alias") {
				// 引用与 `send` 同一套：允许含空格的别名，命中之后的余量就是新名字。
				const candidates = referenceCandidates(restRaw);
				const picked = pickReference(candidates, reference => current.peers.resolve(reference));
				if (!picked) {
					notify(`找不到 QQ 会话：${candidates[0]?.reference ?? "(缺参数)"}`, "warning");
					return;
				}
				current.peers.alias(picked.target.id, picked.body);
				notify(`已把 ${picked.target.id} 标记为「${picked.body}」`);
				return;
			}
			if (verb === "restart") {
				await current.channel.stop();
				try {
					await current.channel.start();
					current.failed = undefined;
					notify("QQ 渠道已重启");
				} catch (error) {
					current.failed = error instanceof Error ? error.message : String(error);
					notify(`重启失败：${error instanceof Error ? error.message : String(error)}`, "error");
				}
				updateStatus(current.ui, current);
				return;
			}
			if (verb === "connect") {
				try {
					notify(await connectQq(current));
				} catch (error) {
					notify(`连接失败：${error instanceof Error ? error.message : String(error)}`, "error");
				}
				updateStatus(current.ui, current);
				return;
			}
			if (verb === "disconnect") {
				try {
					notify(await disconnectQq(current));
				} catch (error) {
					notify(`断开失败：${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}
			if (verb === "panel") {
				try {
					const result = await current.installPanel();
					notify(result.note);
				} catch (error) {
					notify(`注册指令面板失败：${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}
			if (verb === "allow") {
				const [reference] = rest;
				try {
					notify(applyAllowedOpenid(current, reference));
				} catch (error) {
					notify(error instanceof Error ? error.message : String(error), "error");
			}
				return;
			}
			notify(`未知子命令：${verb}\n${QQ_HELP}`, "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		// 只有主会话拥有 QQ 机器人；子会话共享同一个进程级 runtime。
		if (ctx.agent.kind !== "main") return;
		const current = ensureRuntime(pi, ctx);
		// 宿主会把扩展工厂重新绑定到新会话（runtime 仍是同一份）：入站注入要落到当前会话。
		current.inject.sendMessage = (message, options) => pi.sendMessage(message, options);
		if (current.started) {
			updateStatus(current.ui, current);
			return;
		}
		for (const note of current.notes) current.logger.info(`QQ Bot: ${note}`);
		// 后台连，不 await：连网关要等 ready（可能十几秒），而宿主对 handler 有 30s 硬超时
		// （超时会被记成全扩展报错 `handler timed out after 30000ms`）。中间状态由状态栏
		// （连接中 → 已连接 / 连接失败）与日志呈现。
		void connectQq(current)
			.then(message => current.logger[current.started ? "info" : "warn"](`QQ Bot: ${message}`))
			.catch(error => current.logger.warn(`QQ Bot: 启动失败：${error instanceof Error ? error.message : String(error)}`))
			.finally(() => updateStatus(current.ui, current));
		updateStatus(current.ui, current);
	});

	pi.on("agent_end", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const current = runtime;
		if (!current) return;
		current.channel.stopTyping();
		// 会话已排好后续（重试/压缩/提醒/排队 steer）：这轮不是终态，马上还有一轮，别催。
		// 但「等后台任务（bg job）」不算 agent 自己排的后续：agent 已经把控制权交回，
		// 可能很久都不会再醒（`awaitingAsyncWork`），对方不能跟着干等——照常兜底。
		if (!shouldRunReplyFallback(event)) return;
		await dispatchReplyFallback(pi, current, lastAssistantText(event.messages ?? []), {
			awaitingAsyncWork: event.awaitingAsyncWork === true,
		});
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const current = runtime;
		if (!current || !current.started) return;
		current.started = false;
		if (current.heartbeat !== undefined) {
			current.timers.clearInterval(current.heartbeat);
			current.heartbeat = undefined;
		}
		if (current.statusTimer !== undefined) {
			current.timers.clearInterval(current.statusTimer);
			current.statusTimer = undefined;
		}
		// stop 有 5s 上限（ChannelTimeouts.stop）：关不掉也要继续收尾，别撞 handler 超时。
		try {
			await current.channel.stop();
		} catch (error) {
			current.logger.warn("QQ 渠道停止失败", { error: error instanceof Error ? error.message : String(error) });
		}
		// 退出前把会话目录留到磁盘上，下次会话（接手的那一个）还能用同一批 id/别名
		// 与 `lastMsgId`。只有持有者写——否则未配凭据 / 只旁观的会话退出时会用空表覆盖真表。
		if (current.lock?.owned) writePeers(current, current.peers.serialize());
		current.peers.clear();
		current.lock?.release();
		ctx.ui.setStatus(QQ_STATUS_KEY, undefined);
	});
}
