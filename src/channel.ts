/**
 * 渠道编排：入站 QQ 消息 → 准入 → peer 目录 → 宿主 IRC 投递；
 * 出站（模型 `write agent://<peer>`）→ peer 的 deliverIrcMessage → QQ 发送。
 *
 * 全部依赖注入（transport / peers / deliver / timers），因此 bun test 里可以
 * 用假 transport 跑端到端逻辑，不需要网络。
 */
import type { QqBotConfig } from "./config";
import { formatInboundBody } from "./inbound-text";
import type { InboundDelivery } from "./bridge";
import type { QqLogger } from "./log";
import type { PeerDirectory, PeerRecord } from "./peers";
import type { PanelApi } from "./panels";
import { decideInbound } from "./policy";
import { DEFAULT_CHANNEL_TIMEOUTS, withTimeout, type ChannelTimeouts } from "./timeout";
import type { InboundEvent, MediaKind, MediaSource, OutboundTarget, QqTransport } from "./types";

/** 入站处理结果：已投递给宿主 / 暂存待投（宿主导入未就绪）/ 被策略跳过。 */
export type InboundOutcome = "delivered" | "queued" | "skipped" | "handled";

/** 宿主主会话暂时不可投递时最多暂存多少条（会话切换窗口用；超出丢最旧）。 */
const MAX_PENDING_DELIVERIES = 20;

export interface QqTimers {
	setInterval: (fn: () => void, ms: number) => Timer;
	clearInterval: (handle: Timer) => void;
}

export interface QqChannelOptions {
	config: QqBotConfig;
	transport: QqTransport;
	peers: PeerDirectory;
	deliver: (delivery: InboundDelivery) => Promise<boolean>;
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
	#running = false;
	#typingTarget?: OutboundTarget;
	#typingTimer?: Timer;
	#pending: InboundDelivery[] = [];

	constructor(options: QqChannelOptions) {
		this.#options = options;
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
		if (!decision.accept) {
			this.#options.logger.debug?.("QQ 入站被跳过", { reason: decision.reason, scope: event.scope });
			return "skipped";
		}
		const peer = this.#options.peers.ensure(event);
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
		let delivered = false;
		try {
			// 先把更早积压的消息投出去，保持会话内的先后顺序。
			await this.flushPending();
			delivered = await this.#options.deliver(delivery);
			if (!delivered) {
				this.#pending.push(delivery);
				if (this.#pending.length > MAX_PENDING_DELIVERIES) this.#pending.shift();
				this.#options.logger.warn("QQ 消息暂存：宿主主会话尚不可投递", { from: delivery.from });
				return "queued";
			}
			return "delivered";
		} finally {
			// 私聊投递成功后输入态由宿主 agent_end 停；没投出去就别再刷新。
			if (!delivered) this.stopTyping();
		}
	}

	/** 投递暂存队列（启动后、每次入站前、宿主 agent_start 时调用）；返回投递条数。 */
	async flushPending(): Promise<number> {
		let flushed = 0;
		while (this.#pending.length > 0) {
			const delivery = this.#pending[0];
			if (!delivery) break;
			const ok = await this.#options.deliver(delivery);
			if (!ok) break;
			this.#pending.shift();
			flushed += 1;
		}
		if (flushed > 0) this.#options.logger.info("QQ 暂存消息已补投", { flushed });
		return flushed;
	}

	/** 暂存条数（诊断用）。 */
	get pendingCount(): number {
		return this.#pending.length;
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
