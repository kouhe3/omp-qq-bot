/**
 * QQ 侧斜杠命令拦截。
 *
 * 背景（官方文档「发布设置 → 功能配置 → 指令配置」）：QQ 平台的「指令面板」只是
 * C 端展示层——在开放平台管理端配置指令名/介绍（上限 24 条，场景含 QQ群/消息列表
 * 单聊），用户在输入框打 `/` 能看到面板，**点选后仍然是一条普通文本消息**下发给
 * 机器人。平台没有注册命令的 HTTP API，所以匹配与执行必须在客户端拦截——openclaw
 * 插件也是这么做的（其 README：「intercepted before reaching the AI queue」）。
 *
 * 本模块做三件事：
 * 1. 认识的渠道命令 → 自己处理并回一条消息，不打扰模型；
 * 2. 转发白名单里的 omp 扩展命令 → 交给宿主（`session.prompt("/命令 …")`）；
 * 3. 其余 `/xxx` → 当作普通消息交给模型（不静默吞掉）。
 */
import type { ChannelStatus } from "./channel";
import type { QqBotConfig } from "./config";
import type { QqLogger } from "./log";
import { describePeer, type PeerDirectory, type PeerRecord } from "./peers";
import type { InboundEvent } from "./types";

/** 命令 handler 的运行上下文。 */
export interface CommandContext {
	peer: PeerRecord;
	event: InboundEvent;
	/** 空格切分后的参数。 */
	args: string[];
	/** 命令名之后的原始串。 */
	raw: string;
	/** 回复 QQ（自动带上被动回复的 msg_id）。 */
	reply(text: string): Promise<void>;
}

export interface SlashCommand {
	name: string;
	description: string;
	usage?: string;
	handler(ctx: CommandContext): Promise<string | void> | string | void;
}

export interface SlashDeps {
	config: QqBotConfig;
	peers: PeerDirectory;
	logger: QqLogger;
	status(): ChannelStatus;
	/** 中断主会话当前一轮。 */
	abort(): void;
	/** 主会话是否在跑。 */
	isBusy(): boolean;
	/** 该 peer 是否被静音（静音后入站消息不注入模型）。 */
	isMuted(peerId: string): boolean;
	setMuted(peerId: string, muted: boolean): void;
	/** 转发 `/name args` 给宿主扩展命令；返回是否被宿主消费。 */
	forwardCommand(text: string): Promise<boolean>;
	/**
	 * 压缩宿主会话上下文（`AgentSession.compact`）。
	 *
	 * 内建 `/compact` 不能从扩展转发：它的调度在 TUI/RPC 层
	 * （`input-controller.ts`、`rpc-mode.ts`），而 `session.prompt("/x")` 只派发
	 * 扩展/自定义/文件命令（`agent-session.ts:6849-6880`）。所以这里直接调宿主
	 * 的公开方法做代理——全模式（交互/print/RPC）都能用。
	 */
	compact(): Promise<void>;
	/** 上下文占用快照；宿主没给出时返回 undefined。 */
	contextUsage(): { tokens: number; contextWindow: number; percent: number } | undefined;
}

export interface ParsedSlash {
	name: string;
	args: string[];
	raw: string;
	/** `命令?` 形式：只查用法，不执行。 */
	usageQuery: boolean;
}

/** `/name args...` → 结构化；非斜杠返回 undefined。 */
export function parseSlash(text: string): ParsedSlash | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return undefined;
	const body = trimmed.slice(1);
	const spaceIndex = body.search(/\s/);
	const head = spaceIndex === -1 ? body : body.slice(0, spaceIndex);
	const raw = spaceIndex === -1 ? "" : body.slice(spaceIndex + 1).trim();
	if (!head) return undefined;
	const usageQuery = head.endsWith("?");
	const name = (usageQuery ? head.slice(0, -1) : head).toLowerCase();
	if (!name) return undefined;
	return { name, args: raw ? raw.split(/\s+/).filter(Boolean) : [], raw, usageQuery };
}

/**
 * 渠道保留名：本扩展自己的管理面（`/qq connect|disconnect|send|allow|…`）。
 *
 * 为什么不许从 QQ 侧转发回来：`pi.getCommands()` 会返回扩展注册的命令，于是
 * `commands.forward: ["qq"]` 就等于把渠道管理口令发给了外部渠道——QQ 侧用户能
 * `/qq send <别的 peer> 正文`（跨会话外发）、`/qq disconnect`（掐掉渠道）、
 * `/qq allow <自己>`（自我授权）。这是「外部渠道 → 渠道管理面」的提权路径，
 * 配置写错也不该生效，所以硬拦。
 */
const RESERVED_FORWARD_NAMES: Record<string, true> = { qq: true };

export class SlashRouter {
	readonly #deps: SlashDeps;
	readonly #commands = new Map<string, SlashCommand>();

	constructor(deps: SlashDeps) {
		this.#deps = deps;
		// 命令集刻意保持很小：QQ 侧不该看到 omp 的全部命令。
		for (const command of [
			{
				name: "help",
				description: "列出本渠道可用命令",
				handler: () => this.helpText(),
			},
			{
				name: "status",
				description: "渠道状态（连接/传输层/会话数）",
				handler: () => {
					const status = deps.status();
					return [
						`渠道：${status.running ? "运行中" : "未运行"}（transport=${status.transport}）`,
						`凭据：${status.configured ? `已配置 appId=${status.appId}` : "未配置"}`,
						`会话数：${status.peers}`,
					].join("\n");
				},
			},
			{
				name: "list",
				description: "列出已知 QQ 会话",
				handler: () => {
					const known = deps.peers.list();
					if (known.length === 0) return "还没有 QQ 会话";
					// 与 TUI 的 /qq list、工具 qq list 共用同一份格式化（见 src/peers.ts）。
					return [`已知 QQ 会话 ${known.length} 个：`, ...known.map(describePeer)].join("\n");
				},
			},
			{
				name: "alias",
				description: "给会话起别名",
				usage: "<peer id|openid> <名字>",
				handler: ctx => {
					const [reference, ...rest] = ctx.args;
					if (!reference || rest.length === 0) return "用法：/alias <peer id|openid> <名字>";
					const peer = deps.peers.resolve(reference);
					if (!peer) return `找不到会话：${reference}`;
					deps.peers.alias(peer.id, rest.join(" "));
					return `已把 ${peer.id} 标记为「${rest.join(" ")}」`;
				},
			},
			{
				name: "ping",
				description: "连通性检查",
				handler: ctx => `pong（消息延迟 ${Math.max(0, Date.now() - ctx.event.timestamp)}ms）`,
			},
			{
				name: "stop",
				description: "中断当前正在跑的一轮",
				handler: () => {
					if (!deps.isBusy()) return "当前没有在跑的任务";
					deps.abort();
					return "已请求中断当前一轮";
				},
			},
			{
				name: "quiet",
				description: "静音/恢复本会话的入站消息",
				usage: "on|off",
				handler: ctx => {
					const mode = ctx.args[0]?.toLowerCase();
					if (mode !== "on" && mode !== "off") {
						return `当前：${deps.isMuted(ctx.peer.id) ? "静音" : "接收"}（用法：/quiet on|off）`;
					}
					deps.setMuted(ctx.peer.id, mode === "on");
					return mode === "on" ? "已静音：消息不再打扰模型（/quiet off 恢复）" : "已恢复接收";
				},
			},
			{
				// 内建 /usage 的原生代理（见 SlashDeps.contextUsage 注释）。
				name: "usage",
				description: "上下文占用与剩余空间",
				handler: () => {
					const usage = deps.contextUsage();
					if (!usage) return "宿主未提供上下文用量";
					const k = (value: number): string => `${Math.round(value / 100) / 10}k`;
					return `上下文 ${k(usage.tokens)} / ${k(usage.contextWindow)}（${usage.percent}%）；剩余 ${k(
						Math.max(0, usage.contextWindow - usage.tokens),
					)}`;
				},
			},
			{
				// 内建 /compact 的原生代理（见 SlashDeps.compact 注释）。
				name: "compact",
				description: "压缩当前会话上下文",
				handler: async () => {
					await deps.compact();
					const usage = deps.contextUsage();
					return usage ? `已请求压缩；当前上下文 ${usage.percent}%` : "已请求压缩";
				},
			},
		] satisfies SlashCommand[]) {
			this.#commands.set(command.name, command);
		}
		// 配置里写了保留名也别静默失效：启动时说清为什么不生效。
		const refused = deps.config.commands.forward.filter(name => RESERVED_FORWARD_NAMES[name.toLowerCase()] === true);
		if (refused.length > 0) {
			deps.logger.warn("commands.forward 含渠道保留命令，已拒绝转发", { names: refused });
		}
	}

	/** 本路由认识的命令名。 */
	get commandNames(): string[] {
		return [...this.#commands.keys()].sort();
	}

	/** 供指令面板（`/v2/panels`）使用的元素；名称与描述都按平台长度上限裁剪。 */
	panelItems(): { name: string; description: string }[] {
		return [...this.#commands.values()]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map(command => ({ name: command.name, description: command.description }));
	}

	/**
	 * 处理一条可能的命令。
	 * - `handled`：渠道命令已处理（调用方不要再注入模型）
	 * - `forwarded`：已转发给宿主扩展命令
	 * - `ignored`：不是命令 / 不该在这里处理（调用方按普通消息走）
	 */
	async handle(
		event: InboundEvent,
		peer: PeerRecord,
		reply: (text: string) => Promise<void>,
	): Promise<"handled" | "forwarded" | "ignored"> {
		const parsed = parseSlash(event.content);
		if (!parsed) return "ignored";
		if (!this.#allowed(event, parsed.name)) return "ignored";

		const command = this.#commands.get(parsed.name);
		if (command) {
			if (parsed.usageQuery) {
				await reply(`/${command.name}${command.usage ? ` ${command.usage}` : ""} — ${command.description}`);
				return "handled";
			}
			try {
				const result = await command.handler({ peer, event, args: parsed.args, raw: parsed.raw, reply });
				if (typeof result === "string" && result.trim()) await reply(result);
				return "handled";
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.#deps.logger.warn("QQ 命令执行失败", { command: command.name, error: message });
				await reply(`⚠️ /${command.name} 执行失败：${message}`);
				return "handled";
			}
		}

		if (this.#deps.config.commands.forward.includes(parsed.name)) {
			const text = parsed.raw ? `/${parsed.name} ${parsed.raw}` : `/${parsed.name}`;
			const consumed = await this.#deps.forwardCommand(text);
			await reply(consumed ? `已执行 ${text}` : `宿主没有这个命令：${text}`);
			return consumed ? "forwarded" : "handled";
		}

		return "ignored";
	}

	#allowed(event: InboundEvent, name: string): boolean {
		const config = this.#deps.config.commands;
		if (!config.enabled) return false;
		if (event.scope === "group" && !config.inGroups) return false;
		if (config.allowFrom.length > 0) {
			const sender = event.senderId.toLowerCase();
			if (!config.allowFrom.some(openid => openid.toLowerCase() === sender)) return false;
		}
		// 只拦我们认识的命令与转发白名单；其余 `/xxx` 按普通消息处理（用户可能只是打错字）。
		if (this.#commands.has(name)) return true;
		// 渠道保留名不回灌（见 RESERVED_FORWARD_NAMES）：外部渠道不得触达渠道管理面。
		if (RESERVED_FORWARD_NAMES[name] === true) return false;
		return config.forward.includes(name);
	}

	helpText(): string {
		const lines = [`可用命令（${this.#commands.size} 个，\`/命令?\` 查用法）：`];
		for (const command of [...this.#commands.values()].sort((a, b) => a.name.localeCompare(b.name))) {
			lines.push(`- /${command.name} — ${command.description}`);
		}
		if (this.#deps.config.commands.forward.length > 0) {
			lines.push(`- 转发给宿主：${this.#deps.config.commands.forward.map(name => `/${name}`).join("、")}`);
		}
		return lines.join("\n");
	}
}
