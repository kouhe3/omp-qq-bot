/**
 * 渠道编排：入站 QQ 消息 → 准入 → peer 目录 → 注入宿主主会话（见 src/bridge.ts）；
 * 出站（`qq` 工具的 send / `/qq send`）→ QQ 发送。
 *
 * 全部依赖注入（transport / peers / deliver / timers），因此 bun test 里可以
 * 用假 transport 跑端到端逻辑，不需要网络。
 */
import type { QqBotConfig } from "./config";
import { formatInboundBody, formatInboundTranscriptText } from "./inbound-text";
import { InboundDedupe } from "./inbound-dedupe";
import type { InboundDelivery } from "./bridge";
import type { QqLogger } from "./log";
import type { PeerDirectory, PeerRecord } from "./peers";
import type { PanelApi } from "./panels";
import { shortenId } from "./peer-id";
import { decideInbound } from "./policy";
import { DEFAULT_CHANNEL_TIMEOUTS, withTimeout, type ChannelTimeouts } from "./timeout";
import type { TranscriptEntry } from "./transcript";
import type { InboundEvent, MediaKind, MediaSource, OutboundTarget, QqTransport } from "./types";

/** 入站处理结果：已投递给宿主 / 旁听只记转录 / 被策略跳过 / 被命令层就地消费 / 平台重推的重复消息。 */
export type InboundOutcome = "delivered" | "observed" | "skipped" | "handled" | "duplicate";

export interface QqTimers {
	setInterval: (fn: () => void, ms: number) => Timer;
	clearInterval: (handle: Timer) => void;
}

export interface QqChannelOptions {
	config: QqBotConfig;
	transport: QqTransport;
	peers: PeerDirectory;
	/**
	 * 把入站消息送进宿主主会话（见 src/bridge.ts）。注入本身是 fire-and-forget
	 * （一次调用即一次投递，宿主把失败收敛到自己的错误通道），所以没有返回值。
	 */
	deliver: (delivery: InboundDelivery) => void;
	logger: QqLogger;
	/** 托管定时器（宿主 ctx.setInterval）；缺省则不刷新「正在输入」。 */
	timers?: QqTimers;
	/** 「正在输入」保活间隔，默认 50s（QQ 的输入态窗口约 60s）。 */
	typingIntervalMs?: number;
	/**
	 * 注入宿主前的拦截钩子（斜杠命令、静音）。返回 true 表示已消费，
	 * 这次入站不再进入会话上下文。
	 */
	intercept?: (event: InboundEvent, peer: PeerRecord) => Promise<boolean>;
	/** 出站成功后回调（reply guard 用它清掉「待回复」标记）。 */
	onOutbound?: (peerId: string) => void;
	/** 出网调用预算（默认见 DEFAULT_CHANNEL_TIMEOUTS）；单测注入小值。 */
	timeouts?: Partial<ChannelTimeouts>;
	/** 入站幂等表（默认见 src/inbound-dedupe.ts）；单测注入自定义 TTL。 */
	dedupe?: InboundDedupe;
	/**
	 * 转录落盘（Agent Hub 的转录视图据此显示**完整**消息，卡片正文是截断过的）。
	 * 记白名单内所有入站（含未 @ 的群消息旁听，含附件 URL）与我们发出的出站；
	 * 白名单外/空消息不记。
	 */
	transcript?: { record(peerId: string, entry: TranscriptEntry): void };
}


export interface ChannelStatus {
	running: boolean;
	/** 传输层真的连上了（websocket 要等网关 ready；mock 启动即连上）。 */
	connected: boolean;
	transport: "sdk" | "mock";
	configured: boolean;
	appId?: string;
	peers: number;
}

export class QqChannel {
	readonly #options: QqChannelOptions;
	readonly #dedupe: InboundDedupe;
	#running = false;
	#typingTarget?: OutboundTarget;
	#typingTimer?: Timer;

	constructor(options: QqChannelOptions) {
		this.#options = options;
		this.#dedupe = options.dedupe ?? new InboundDedupe();
	}

	get running(): boolean {
		return this.#running;
	}

	/** QQ OpenAPI 直连（指令面板用）；网关未连接时为 undefined。 */
	get panelApi(): PanelApi | undefined {
		return this.#options.transport.api;
	}

	async start(): Promise<void> {
		if (this.#running) return;
		this.#running = true;
		try {
			// 传输层的 start 只承诺「启动动作已完成/首个结果已到」，不承诺连接生命周期：
			// SDK 的 WS 模式在 stop 之前不会 resolve，直接 await 会撞宿主 30s handler 超时。
			await withTimeout(this.#options.transport.start(), this.#timeouts.start, "启动 QQ 渠道");
		} catch (error) {
			this.#running = false;
			throw error;
		}
	}

	async stop(): Promise<void> {
		this.stopTyping();
		if (!this.#running) return;
		this.#running = false;
		await withTimeout(this.#options.transport.stop(), this.#timeouts.stop, "停止 QQ 渠道");
	}

	get #timeouts(): ChannelTimeouts {
		return { ...DEFAULT_CHANNEL_TIMEOUTS, ...this.#options.timeouts };
	}

	async handleInbound(event: InboundEvent): Promise<InboundOutcome> {
		const decision = decideInbound(this.#options.config, event);
		if (!decision.record) {
			this.#options.logger.debug?.("QQ 入站被跳过", { reason: decision.reason, scope: event.scope });
			return "skipped";
		}
		// 平台会重推同一条消息（见 src/inbound-dedupe.ts）：一次入站只认一次，
		// 否则重复进上下文、重复触发命令，回复也会跟着发两遍。
		if (!this.#dedupe.accept(event)) {
			this.#options.logger.debug?.("QQ 入站重复投递，已丢弃", {
				scope: event.scope,
				messageId: event.messageId,
			});
			return "duplicate";
		}
		// 未 @ 的群消息（全量群消息旁听）：只登记会话、记转录，不更新 lastMsgId、
		// 不投递、不跑命令拦截/静音——只有 @ 机器人（或 requireMention=false）才进会话。
		const peer = this.#options.peers.ensure(event, { passive: !decision.accept });
		// 转录在 intercept **之前**记：这是渠道收发的全量账（含被拦下的命令/静音消息的原文），
		// 原卡片正文有 8000 字符上限、命令回复也只记一半，都不是「完整消息」。写正文+引用+
		// 附件 URL，模型 `qq log` 可以按 URL 回去下载群文件。
		const senderName = event.senderName ?? (event.scope === "group" ? shortenId(event.senderId) : undefined);
		this.#options.transcript?.record(peer.id, {
			role: "user",
			text: formatInboundTranscriptText(event),
			ts: event.timestamp,
			...(senderName ? { senderName } : {}),
		});
		if (!decision.accept) {
			this.#options.logger.debug?.("QQ 群消息旁听记录，未投递", { reason: decision.reason, scope: event.scope });
			return "observed";
		}
		if (this.#options.intercept && (await this.#options.intercept(event, peer))) return "handled";
		const body = formatInboundBody(event, this.#options.config.groupHistory);
		const target: OutboundTarget = { scope: peer.scope, targetId: peer.targetId, msgId: event.messageId };
		if (peer.scope === "c2c") this.startTyping(target);
		const delivery: InboundDelivery = {
			messageId: event.messageId,
			from: peer.id,
			body,
			ts: event.timestamp,
		};
		this.#options.deliver(delivery);
		// 私聊的输入态由宿主 agent_end 停掉。
		return "delivered";
	}

	/** 出站文本：peer.lastMsgId 存在时走 QQ 被动回复（否则为主动推送）。 */
	async sendText(peer: PeerRecord, text: string): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed) throw new Error("QQ 消息内容为空");
		// 平台调用可能挂住（网络/限频重试）；agent_end 与命令 handler 都在这条路径上。
		await withTimeout(
			this.#options.transport.sendText(
				{ scope: peer.scope, targetId: peer.targetId, msgId: peer.lastMsgId },
				trimmed,
			),
			this.#timeouts.send,
			"发送 QQ 消息",
		);
		// 发出去的那份也进转录，Hub 视图里能看到完整往返。
		this.#options.transcript?.record(peer.id, { role: "assistant", text: trimmed });
		this.#options.peers.touch(peer.id);
		this.#options.onOutbound?.(peer.id);
	}

	async sendMedia(peer: PeerRecord, kind: MediaKind, source: MediaSource): Promise<void> {
		if (!source.path && !source.url && !source.bytes) throw new Error("媒体来源缺失：需要 path / url / bytes");
		await withTimeout(
			this.#options.transport.sendMedia(
				{ scope: peer.scope, targetId: peer.targetId, msgId: peer.lastMsgId },
				{ ...source, kind },
			),
			this.#timeouts.send,
			"发送 QQ 媒体",
		);
		this.#options.peers.touch(peer.id);
		this.#options.onOutbound?.(peer.id);
	}

	/** 私有聊开始刷新「正在输入」。 */
	startTyping(target: OutboundTarget): void {
		if (!this.#options.transport.sendTyping) return;
		this.stopTyping();
		this.#typingTarget = target;
		void this.#options.transport.sendTyping(target).catch(() => {});
		const timers = this.#options.timers;
		if (!timers) return;
		this.#typingTimer = timers.setInterval(() => {
			const current = this.#typingTarget;
			if (!current) return;
			void this.#options.transport.sendTyping?.(current).catch(() => {});
		}, this.#options.typingIntervalMs ?? 50_000);
	}

	stopTyping(): void {
		if (this.#typingTimer !== undefined) this.#options.timers?.clearInterval(this.#typingTimer);
		this.#typingTimer = undefined;
		this.#typingTarget = undefined;
	}

	status(): ChannelStatus {
		return {
			running: this.#running,
			connected: this.#running && this.#options.transport.isConnected?.() === true,
			transport: this.#options.transport.kind,
			configured: this.#options.config.configured,
			appId: this.#options.config.appId,
			peers: this.#options.peers.list().length,
		};
	}
}
