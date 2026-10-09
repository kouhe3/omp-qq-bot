/**
 * 入站 QQ 消息 → 宿主主会话的注入。
 *
 * 走宿主扩展 API 的 `pi.sendMessage`（`deliverAs: "aside"`）：会话空闲时它按一条
 * 带 `triggerTurn` 的注入唤起一轮，流式中则在下一个 step 边界作为非打断 aside 落地
 * ——正是渠道需要的行为，而且这是宿主给扩展准备的公开面。
 *
 * **为什么不走 IRC**：上游 omp 的 IRC（`IrcBus` / `deliverIrcMessage` /
 * `irc:incoming` 卡片）是给 omp 内部 agent 之间通信设计的，不是给外部渠道准备的。
 * 借用它会连带一串不属于渠道的语义：`write agent://all` 广播把外部渠道也算进去、
 * Agent Hub 把 peer 当真实会话去 attach、`history://` 先读替身的空 `messages` 等。
 * 渠道自己只需要「收得进来、发得出去」，所以入站走 sendMessage、出站走 qq 工具。
 *
 * 代价（有意取舍）：宿主对主会话不做任何代发，模型必须**显式**调用发送面；模型若
 * 只把答案写在自己输出里，对方什么都收不到 —— 由 `src/reply-guard.ts` 兜底。
 */
import type { QqLogger } from "./log";
import { stripControl } from "./sanitize";

/** 一条要注入宿主会话的入站消息。 */
export interface InboundDelivery {
	/** QQ 消息 id。 */
	messageId: string;
	/** 发送方 peer id（`qq-c2c-<openid>` / `qq-group-<openid>`）。 */
	from: string;
	/** 已渲染的正文（见 src/inbound-text.ts）。 */
	body: string;
	ts: number;
}

/** 注入用的自定义消息类型（TUI 卡片标题、转录里的 `customType`）。 */
export const QQ_INCOMING_TYPE = "qq:incoming";

/** `pi.sendMessage` 的结构子集；生产里由 index.ts 绑定到宿主。 */
export interface InboundInjector {
	sendMessage(
		message: { customType: string; content: string; display: boolean; attribution: "agent" },
		options: { deliverAs: "aside"; triggerTurn: boolean },
	): void;
}

export interface HostSinkOptions {
	inject: InboundInjector;
	logger: QqLogger;
}

/**
 * 生成入站投递函数。宿主把 `sendMessage` 的错误上报收敛在自己的通道里（扩展侧看不到
 * 返回值，也没有失败回调），所以这里没有「投递失败」分支——一次调用就是一次投递。
 */
export function createHostSink(options: HostSinkOptions): (delivery: InboundDelivery) => void {
	return delivery => {
		const content = stripControl(delivery.body).trim();
		if (content.length === 0) {
			options.logger.warn("QQ 入站正文为空，未注入", { from: delivery.from });
			return;
		}
		// display：人在 TUI 里看得见这条入站；aside + triggerTurn：空闲时唤起一轮。
		options.inject.sendMessage(
			{ customType: QQ_INCOMING_TYPE, content, display: true, attribution: "agent" },
			{ deliverAs: "aside", triggerTurn: true },
		);
	};
}
