/**
 * 真实传输层：`@tencent-connect/qqbot-nodejs` 的 QQ 官方 SDK。
 *
 * 只做三件事：把 SDK 的中间件链配好、把入站消息映射成 `InboundEvent`、
 * 把出站调用翻译成 SDK 调用。准入策略不在这里（见 `src/policy.ts`）。
 */
import {
	ApiError,
	MediaFileType,
	QQBot,
	contentSanitizer,
	historyBuffer,
	messageFilter,
	quoteRef,
	typingIndicator,
	type MiddlewareContext,
	type QQBotInboundMessage,
} from "@tencent-connect/qqbot-nodejs";
import { chunkText } from "@tencent-connect/qqbot-nodejs/protocol";
import type { QqBotConfig } from "../config";
import type { QqLogger } from "../log";
import type { PanelApi } from "../panels";
import type { InboundEvent, MediaKind, MediaSource, OutboundTarget, QqTransport } from "../types";

const MEDIA_FILE_TYPE: Record<MediaKind, MediaFileType> = {
	image: MediaFileType.IMAGE,
	video: MediaFileType.VIDEO,
	voice: MediaFileType.VOICE,
	file: MediaFileType.FILE,
};

/**
 * 被动回复预算（官方「消息收发概述」）：
 * - 单聊：窗口 60 分钟，同一条 msg_id 最多回复 4 次
 * - 群聊：窗口 5 分钟，同一条 msg_id 最多回复 5 次
 * 超出次数、窗口过期都会发送失败（304026/304027 一类错误）。
 */
const REPLY_BUDGET: Record<"c2c" | "group", number> = { c2c: 4, group: 5 };
/** 每条消息字符上限 5000；取 2000 让常见回复落在回复次数预算内。 */
const CHUNK_CHARS = 2000;

/** 启动预算：等「网关 ready 或启动期报错」的上限；超时视为仍在连接。 */
const START_BUDGET_MS = 15_000;

/** 只给上面的 race 当计时器用；unref 掉，别拖住进程退出。 */
function sleep(ms: number): Promise<void> {
	return new Promise(resolve => {
		const handle = setTimeout(resolve, ms);
		handle.unref?.();
	});
}

/** QQ 时间戳是秒级字符串（偶发 ISO）；统一成 epoch ms。 */
function toEpochMs(raw: string | number): number {
	if (typeof raw === "number") return raw < 1e12 ? raw * 1000 : raw;
	const numeric = Number(raw);
	if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
	const parsed = Date.parse(raw);
	return Number.isNaN(parsed) ? Date.now() : parsed;
}

/**
 * 群聊消息是否 @ 了机器人。
 *
 * 平台的 `GROUP_AT_MESSAGE_CREATE` 事件本身只在 @机器人 时下发，且实测 payload
 * 不带 `mentions` 字段（只有 `content` 里被剥掉 @ 后的正文）；因此必须先认事件名。
 * 带 `mentions` 的事件再按 `is_you` 兜底判定。
 */
export function isGroupMentioned(msg: { rawEventType: string; mentions?: ReadonlyArray<{ is_you?: boolean }> }): boolean {
	if (msg.rawEventType === "GROUP_AT_MESSAGE_CREATE") return true;
	return msg.mentions?.some(mention => mention.is_you === true) === true;
}

/** 把 SDK 的裸错误补上「用户该怎么办」，模型/用户看到的是可操作信息。 */
function describeSendError(error: unknown): Error {
	if (error instanceof ApiError) {
		const biz = [error.bizCode ? `code=${error.bizCode}` : undefined, error.bizMessage].filter(Boolean).join(" ");
		const expired = /msg_id|过期|expire/i.test(`${error.bizMessage ?? ""} ${error.message}`);
		const hint = expired
			? `（QQ 被动回复窗口：单聊 60 分钟/最多 4 次，群聊 5 分钟/最多 5 次；超出后需用户先发新消息）`
			: "";
		return new Error(`QQ ${error.path} ${error.httpStatus}${biz ? ` ${biz}` : ""}${hint}`, { cause: error });
	}
	return error instanceof Error ? error : new Error(String(error));
}

export interface SdkTransportOptions {
	config: QqBotConfig;
	logger: QqLogger;
	/** 入站回调；解析失败/不支持的会话类型不会调用它。 */
	onInbound: (event: InboundEvent) => void | Promise<void>;
}

export class SdkTransport implements QqTransport {
	readonly kind = "sdk" as const;
	readonly #options: SdkTransportOptions;
	#bot?: QQBot;
	#connected = false;

	constructor(options: SdkTransportOptions) {
		this.#options = options;
	}

	/** 未连接时返回 undefined，由调用方给出可读错误（而不是在这里抛）。 */
	get api(): PanelApi | undefined {
		return this.#bot?.api;
	}

	async start(): Promise<void> {
		const { config, logger } = this.#options;
		if (!config.appId || !config.appSecret) throw new Error(`缺少 QQ Bot 凭据（见 ${config.configPath} 或 QQBOT_APP_ID/QQBOT_APP_SECRET）`);
		const bot = new QQBot({
			appId: config.appId,
			appSecret: config.appSecret,
			accountId: config.appId,
			markdownSupport: config.markdown,
			logger,
		});
		// 中间件链：自回声/去重 → 清洗 → 群上下文 → 引用解析 → 输入态。
		bot.use(messageFilter());
		bot.use(contentSanitizer({ stripBotMention: true, stripAllMentions: true, parseFaceTags: true }));
		bot.use(historyBuffer({ limit: Math.max(config.groupHistory * 4, 20) }));
		bot.use(quoteRef());
		bot.use(typingIndicator());
		bot.on("message", (ctx, msg) => this.#onMessage(ctx, msg));
		bot.on("error", error => {
			this.#connected = false;
			logger.error("QQ 网关错误", { error: error.message });
		});
		const markReady = (): void => {
			this.#connected = true;
		};
		bot.on("ready", () => {
			markReady();
			logger.info("QQ 网关已连接", { appId: config.appId });
		});
		// RESUMED：断线重连后恢复会话，同样是「连上了」。
		bot.on("resumed", markReady);
		this.#bot = bot;
		this.#connected = false;

		/**
		 * `QQBot.start()` 的契约是「在 stop 或被 abort 之前一直挂着」（SDK 文档原话：
		 * Resolves when stop or the abort signal terminates the connection）——**绝不能
		 * await 它**，否则扩展的 session_start / 命令 handler 会一直挂到宿主 30s 硬超时
		 * （`handler timed out after 30000ms`）。
		 *
		 * 这里只等「首个结果」：网关 ready（连上）或启动期报错（凭据无效、拿 token 失败）。
		 * 到点还没 ready 就返回，连接过程继续在后台跑，状态栏显示「连接中」。
		 */
		const ready = new Promise<void>(resolve => {
			bot.on("ready", () => resolve());
		});
		const failure = bot.start().then(
			() => new Promise<never>(() => {}), // 正常 resolve＝被 stop 了，不是启动失败
			(error: unknown) => {
				this.#connected = false;
				const failure = error instanceof Error ? error : new Error(String(error));
				logger.error("QQ 网关启动失败", { error: failure.message });
				throw failure;
			},
		);
		// 到点仍未 ready：连接过程继续在后台跑（状态栏显示「连接中」），但启动期真错误要抛给调用方。
		await Promise.race([ready, failure, sleep(START_BUDGET_MS)]);
	}

	/** 网关当前是否连着（状态栏与 tool status 据此显示「已连接」）。 */
	isConnected(): boolean {
		return this.#connected;
	}

	async stop(): Promise<void> {
		this.#connected = false;
		this.#bot?.stop();
		this.#bot = undefined;
	}

	async #onMessage(ctx: MiddlewareContext, msg: QQBotInboundMessage): Promise<void> {
		const event = this.#toInboundEvent(ctx, msg);
		if (!event) return;
		await this.#options.onInbound(event);
	}

	#toInboundEvent(ctx: MiddlewareContext, msg: QQBotInboundMessage): InboundEvent | undefined {
		if (msg.kind !== "c2c" && msg.kind !== "group") {
			this.#options.logger.debug?.("忽略未支持的会话类型", { kind: msg.kind });
			return undefined;
		}
		const targetId = msg.kind === "c2c" ? msg.senderId : msg.groupOpenid;
		if (!targetId) {
			this.#options.logger.debug?.("忽略缺少会话 id 的入站消息", { kind: msg.kind });
			return undefined;
		}
		const state = ctx.state;
		const attachments = (msg.attachments ?? []).map(attachment => ({
			contentType: attachment.content_type,
			url: attachment.url,
			filename: attachment.filename,
			asrText: attachment.asr_refer_text,
		}));
		const history = (state.history ?? []).map(entry => ({
			senderId: entry.senderId,
			senderName: entry.senderName,
			content: entry.content,
			timestamp: entry.timestamp,
		}));
		return {
			scope: msg.kind,
			targetId,
			senderId: msg.senderId,
			senderName: msg.senderName,
			content: msg.content,
			messageId: msg.messageId,
			timestamp: toEpochMs(msg.timestamp),
			// 群聊没有 @ 视为旁听；私聊恒为定向消息。
			mentioned: msg.kind === "group" ? isGroupMentioned(msg) : undefined,
			...(attachments.length ? { attachments } : {}),
			...(state.quote?.text?.trim() ? { quote: state.quote.text.trim() } : {}),
			...(history.length ? { history } : {}),
		};
	}

	async sendText(target: OutboundTarget, text: string): Promise<void> {
		const bot = this.#requireBot();
		const budget = REPLY_BUDGET[target.scope];
		const all = chunkText(text, CHUNK_CHARS);
		const chunks = all.slice(0, budget);
		if (all.length > chunks.length) {
			this.#options.logger.warn("QQ 被动回复次数已达上限，消息被截断", {
				scope: target.scope,
				chunks: all.length,
				budget,
			});
		}
		try {
			// 同一 msg_id 的 msg_seq 由 SDK 递增，相同 msg_id+msg_seq 重复发送会被平台拒绝。
			for (const chunk of chunks) {
				await bot.sendText({ scope: target.scope, targetId: target.targetId, msgId: target.msgId }, chunk);
			}
		} catch (error) {
			throw describeSendError(error);
		}
	}

	async sendMedia(target: OutboundTarget, media: MediaSource & { kind: MediaKind }): Promise<void> {
		const bot = this.#requireBot();
		try {
			await bot.sendMedia({
				target: { scope: target.scope, targetId: target.targetId, msgId: target.msgId },
				fileType: MEDIA_FILE_TYPE[media.kind],
				...(media.path ? { localPath: media.path } : {}),
				...(media.url ? { url: media.url } : {}),
				...(media.bytes ? { buffer: Buffer.from(media.bytes) } : {}),
				...(media.fileName ? { fileName: media.fileName } : {}),
				...(media.content ? { content: media.content } : {}),
			});
		} catch (error) {
			throw describeSendError(error);
		}
	}

	async sendTyping(target: OutboundTarget): Promise<void> {
		await this.#requireBot().sendTyping({ scope: target.scope, targetId: target.targetId, msgId: target.msgId }, 60);
	}

	#requireBot(): QQBot {
		if (!this.#bot) throw new Error("QQ Bot 尚未启动");
		return this.#bot;
	}
}
