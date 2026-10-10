/**
 * 入站 QQ 消息 → 宿主主会话的注入。
 *
 * 走宿主扩展 API 的 `pi.sendMessage`（`deliverAs: "steer"`），与 omp IRC 对 subagent
 * 的入站一致（`IrcBridge.deliver`：流式中 `agent.steer(...)` / 打断队列，空闲 `wakeForIrc`
 * 起一轮）。宿主侧分派见 `AgentSession.#dispatchCustomMessage`：
 *   流式中 → `agent.steer(message)`，作为 live steer 插进当前 run（**打断**当前回合）；
 *   空闲   → `triggerTurn` 起一轮。
 * 所以端到端只调一次 `sendMessage`，状态由宿主判定，扩展不必自己看 isStreaming。
 *
 * 代价（有意取舍）：QQ 来消息会打断正在跑的一轮——这正是渠道想要的语义（对方在等回话，
 * 不该排在当前回合之后），但它不是「静默塞进上下文」：主会话上正在做的事会被切到。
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
		options: { deliverAs: "steer"; triggerTurn: boolean },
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
		// display：人在 TUI 里看得见这条入站；steer + triggerTurn：流式中打断当前 run，
		// 空闲时起一轮（判定在宿主侧，见文件头）。
		options.inject.sendMessage(
			{ customType: QQ_INCOMING_TYPE, content, display: true, attribution: "agent" },
			{ deliverAs: "steer", triggerTurn: true },
		);
	};
}
