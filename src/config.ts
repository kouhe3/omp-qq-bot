/**
 * 扩展配置：`<agentDir>/qqbot.json`（可选） + 环境变量覆盖。
 *
 * 默认值刻意宽松：不配任何东西时扩展照样加载（工具/命令可用），只是不会连
 * QQ 网关，`/qq status` 会说明缺什么。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

export type QqTransportKind = "websocket" | "mock";

export interface QqBotConfig {
	appId?: string;
	appSecret?: string;
	/** 机器人是否有 markdown 权限；开了则用 msg_type=2 发送。 */
	markdown: boolean;
	transport: QqTransportKind;
	/** transport=mock 时的收发目录（e2e/离线联调用）。 */
	mockDir?: string;
	/** peer 表与单实例锁的落脚目录；默认 agentDir（不配也可，配了可跑互不干扰的第二份实例）。 */
	stateDir: string;
	/** 群白名单：`"*"` 表示所有群；空数组表示不响应任何群。 */
	groups: "*" | string[];
	/**
	 * 群聊是否必须 @机器人 才投递（唤起模型/执行命令）。未 @ 的群消息不会投递，
	 * 但白名单内非空的仍写入转录（平台开启「接收所有消息」时才有全量群消息），
	 * 可用 `qq log` 读正文与附件下载 URL。
	 */
	requireMention: boolean;
	/** 群聊随消息附带给模型的最近上下文条数。 */
	groupHistory: number;
	/** 持久化的 peer 上限（按最近活跃淘汰）。 */
	peerLimit: number;
	/** QQ 侧斜杠命令（见 src/commands.ts）。 */
	commands: {
		/** 总开关；关掉后所有 /xxx 都当普通消息。 */
		enabled: boolean;
		/** 是否允许群聊里发命令（默认否：群里任何人都能发命令太危险）。 */
		inGroups: boolean;
		/** 允许发命令的 openid 白名单；空 = 不限（私聊）。 */
		allowFrom: string[];
		/** 转发给宿主 omp 扩展命令的白名单；空 = 不转发（omp 命令太多，默认不暴露）。 */
		forward: string[];
		/** 启动时用 REST API（`/v2/panels`）注册 c2c 全局指令面板；默认 false（不擅自产生平台侧状态）。 */
		panel: boolean;
	};
	/**
	 * 一轮结束、对方还没收到任何出站时的兜底（见 src/reply-guard.ts）。
	 * - `remind`（默认）：注入一条提醒，同一个入站只提醒一次；
	 * - `relay`：直接把该轮最后一段助手正文发给对方；
	 * - `off`：只记日志。
	 */
	replyFallback: "remind" | "relay" | "off";
	configPath: string;
	/** 能连网关的前提：凭据齐全。 */
	configured: boolean;
}

export interface QqConfigLoad {
	config: QqBotConfig;
	/** 配置来源/忽略项说明，启动日志与 `/qq status` 共用。 */
	notes: string[];
}

/** 环境变量解析结果；未设置的字段为 undefined，不覆盖文件值。 */
interface EnvOverrides {
	appId?: string;
	appSecret?: string;
	markdown?: boolean;
	transport?: QqTransportKind;
	mockDir?: string;
	stateDir?: string;
	groups?: "*" | string[];
	requireMention?: boolean;
	groupHistory?: number;
	commandsEnabled?: boolean;
	commandsInGroups?: boolean;
	commandAllowFrom?: string[];
	commandForward?: string[];
	commandPanel?: boolean;
	replyFallback?: "remind" | "relay" | "off";
}

const CONFIG_FILENAME = "qqbot.json";
const MAX_GROUP_HISTORY = 50;
const MAX_PEERS = 1000;

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asPositiveInt(value: unknown, max: number): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max ? value : undefined;
}

/** 兼容 `"*"`（全放开）、数组（白名单）、逗号分隔字符串（env）。 */
function parseGroups(value: unknown): "*" | string[] | undefined {
	if (value === "*") return "*";
	if (Array.isArray(value)) {
		return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map(entry => entry.trim());
	}
	const raw = asString(value);
	if (raw === undefined) return undefined;
	if (raw === "*") return "*";
	return raw.split(",").map(entry => entry.trim()).filter(Boolean);
}

function asBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	const raw = asString(value)?.toLowerCase();
	if (raw === undefined) return undefined;
	return !(raw === "0" || raw === "false" || raw === "no");
}

interface ConfigFile {
	appId?: unknown;
	appSecret?: unknown;
	markdown?: unknown;
	groups?: unknown;
	requireMention?: unknown;
	groupHistory?: unknown;
	peerLimit?: unknown;
	transport?: unknown;
	mockDir?: unknown;
	commands?: unknown;
	replyFallback?: unknown;
}

/** 逗号分隔/数组都接受，返回字符串列表。 */
function parseStringList(value: unknown): string[] | undefined {
	if (Array.isArray(value)) {
		return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map(entry => entry.trim());
	}
	const raw = asString(value);
	if (raw === undefined) return undefined;
	return raw.split(",").map(entry => entry.trim()).filter(Boolean);
}

interface CommandsFile {
	enabled?: unknown;
	inGroups?: unknown;
	allowFrom?: unknown;
	forward?: unknown;
	panel?: unknown;
}

function readCommandsFile(value: unknown, notes: string[]): CommandsFile {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		notes.push("commands 配置必须是对象，已忽略");
		return {};
	}
	return value as CommandsFile;
}

function readConfigFile(filePath: string, notes: string[]): ConfigFile {
	let text: string;
	try {
		text = readFileSync(filePath, "utf8");
	} catch (error) {
		// 缺文件是正常情况：全部走默认值。
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			notes.push(`读取 ${filePath} 失败：${error instanceof Error ? error.message : String(error)}`);
		}
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		notes.push(`${filePath} 不是合法 JSON（${error instanceof Error ? error.message : String(error)}），已忽略`);
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		notes.push(`${filePath} 顶层必须是对象，已忽略`);
		return {};
	}
	notes.push(`配置文件：${filePath}`);
	return parsed as ConfigFile;
}

/** 环境变量优先于文件；记录每个实际生效的覆盖，避免“改了 env 没反应”的困惑。 */
function readEnv(env: Record<string, string | undefined>, notes: string[]): EnvOverrides {
	const out: EnvOverrides = {};
	const take = <K extends keyof EnvOverrides>(key: K, raw: string | undefined, parse: (v: string) => EnvOverrides[K]) => {
		if (raw === undefined || raw.trim() === "") return;
		const parsed = parse(raw);
		if (parsed === undefined) {
			notes.push(`env ${envName(key)} 值非法，已忽略`);
			return;
		}
		out[key] = parsed;
		notes.push(`env ${envName(key)} 生效`);
	};
	take("appId", env.QQBOT_APP_ID, asString as (v: string) => string | undefined);
	take("appSecret", env.QQBOT_APP_SECRET, asString as (v: string) => string | undefined);
	take("markdown", env.QQBOT_MARKDOWN, asBoolean as (v: string) => boolean | undefined);
	take("transport", env.QQBOT_TRANSPORT, raw => {
		const value = raw.toLowerCase();
		return value === "mock" || value === "websocket" ? value : undefined;
	});
	take("mockDir", env.QQBOT_MOCK_DIR, asString as (v: string) => string | undefined);
	take("stateDir", env.QQBOT_STATE_DIR, asString as (v: string) => string | undefined);
	take("groups", env.QQBOT_GROUPS, parseGroups);
	take("requireMention", env.QQBOT_REQUIRE_MENTION, asBoolean as (v: string) => boolean | undefined);
	take("groupHistory", env.QQBOT_GROUP_HISTORY, raw => asPositiveInt(Number(raw), MAX_GROUP_HISTORY));
	take("commandsEnabled", env.QQBOT_COMMANDS, asBoolean as (v: string) => boolean | undefined);
	take("commandsInGroups", env.QQBOT_COMMANDS_IN_GROUPS, asBoolean as (v: string) => boolean | undefined);
	take("commandAllowFrom", env.QQBOT_COMMAND_ALLOW_FROM, parseStringList);
	take("commandForward", env.QQBOT_COMMAND_FORWARD, parseStringList);
	take("commandPanel", env.QQBOT_COMMAND_PANEL, asBoolean as (v: string) => boolean | undefined);
	take("replyFallback", env.QQBOT_REPLY_FALLBACK, raw => {
		const value = raw.toLowerCase();
		return value === "remind" || value === "relay" || value === "off" ? value : undefined;
	});
	return out;
}

/** QQBOT_GROUP_HISTORY ← groupHistory；只在报错信息里用。 */
function envName(key: keyof EnvOverrides): string {
	return `QQBOT_${key.replace(/[A-Z]/g, c => `_${c}`).toUpperCase()}`;
}

export interface QqConfigOptions {
	env?: Record<string, string | undefined>;
	/** 追加说明的输出，便于测试断言。 */
	notes?: string[];
}

export function loadConfig(agentDir: string, options: QqConfigOptions = {}): QqConfigLoad {
	const notes = options.notes ?? [];
	const env = options.env ?? (process.env as Record<string, string | undefined>);
	// 配置文件位置可被 `QQBOT_CONFIG_PATH` 改写（与 `QQBOT_STATE_DIR` 对称）：跑第二份实例用另一份
	// 配置，或让 e2e 与机器上真实的 `qqbot.json` 隔离（指向一个不存在的路径 = 全默认）。
	const configFile = asString(env.QQBOT_CONFIG_PATH) ?? path.join(agentDir, CONFIG_FILENAME);
	const file = readConfigFile(configFile, notes);
	const overrides = readEnv(env, notes);
	const commandsFile = readCommandsFile(file.commands, notes);

	const fileTransport = asString(file.transport);
	const fileReplyFallback = asString(file.replyFallback)?.toLowerCase();
	const transport: QqTransportKind =
		overrides.transport ?? (fileTransport === "mock" ? "mock" : "websocket");
	const groups = overrides.groups ?? parseGroups(file.groups) ?? "*";
	const appId = overrides.appId ?? asString(file.appId);
	const appSecret = overrides.appSecret ?? asString(file.appSecret);

	const config: QqBotConfig = {
		appId,
		appSecret,
		markdown: overrides.markdown ?? asBoolean(file.markdown) ?? false,
		transport,
		mockDir: overrides.mockDir ?? asString(file.mockDir),
		stateDir: overrides.stateDir ?? agentDir,
		groups,
		requireMention: overrides.requireMention ?? asBoolean(file.requireMention) ?? true,
		groupHistory: overrides.groupHistory ?? asPositiveInt(file.groupHistory, MAX_GROUP_HISTORY) ?? 5,
		peerLimit: asPositiveInt(file.peerLimit, MAX_PEERS) ?? 200,
		commands: {
			enabled: overrides.commandsEnabled ?? asBoolean(commandsFile.enabled) ?? true,
			inGroups: overrides.commandsInGroups ?? asBoolean(commandsFile.inGroups) ?? false,
			allowFrom: overrides.commandAllowFrom ?? parseStringList(commandsFile.allowFrom) ?? [],
			forward: overrides.commandForward ?? parseStringList(commandsFile.forward) ?? [],
			panel: overrides.commandPanel ?? asBoolean(commandsFile.panel) ?? false,
		},
		replyFallback:
			overrides.replyFallback ?? (fileReplyFallback === "relay" || fileReplyFallback === "off" ? fileReplyFallback : "remind"),
		configPath: configFile,
		configured: Boolean(appId && appSecret),
	};

	if (config.transport === "mock") {
		notes.push(config.mockDir ? `mock 传输层目录：${config.mockDir}` : "transport=mock 但缺 mockDir，收不到入站消息");
	} else if (!config.configured) {
		notes.push(`未配置凭据：写入 ${config.configPath} 或设置 QQBOT_APP_ID / QQBOT_APP_SECRET`);
	}
	if (config.groups !== "*" && config.groups.length === 0) notes.push("群白名单为空：只响应私聊");
	if (config.requireMention) {
		notes.push("群聊仅在 @机器人 时投递（未 @ 消息只记转录，可用 qq log 读；QQBOT_REQUIRE_MENTION=0 关闭）");
	}
	if (config.commands.enabled) {
		notes.push(
			`斜杠命令：私聊可用${config.commands.inGroups ? "、群聊可用" : "（群聊禁用）"}` +
				`${config.commands.forward.length ? `，转发 ${config.commands.forward.map(name => `/${name}`).join("、")}` : "，不转发宿主命令"}`,
		);
	} else {
		notes.push("斜杠命令已关闭（QQBOT_COMMANDS=1 开启）");
	}
	if (config.commands.panel) notes.push("启动时注册 c2c 全局指令面板（/v2/panels）");
	notes.push(
		config.replyFallback === "relay"
			? "一轮结束仍未回复时：代发该轮最后一段正文（replyFallback=relay）"
			: config.replyFallback === "off"
				? "一轮结束仍未回复时：只记日志（replyFallback=off）"
				: "一轮结束仍未回复时：提醒模型一次（replyFallback=remind）",
	);

	return { config, notes };
}
