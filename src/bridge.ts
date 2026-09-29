/**
 * 入站 QQ 消息 → 宿主主会话的 IRC 投递。
 *
 * 走主会话自己的 `deliverIrcMessage`（宿主 IrcBridge 的公开方法）：它与 peer
 * 之间的消息完全同一条路径——空闲时唤起一轮（wake），流式中作为下个
 * step 边界的 interrupting aside，卡片类型同样是 `irc:incoming`。
 *
 * 为什么不走 `IrcBus`：宿主没有把 `IrcBus`/`executeSend` 放进包导出面，
 * 而扩展禁止运行时 import 宿主包；主会话对象则可以从 AgentRegistry 拿到。
 * 代价：模型若正阻塞在 `wait` 的 mailbox 上，消息不会作为 wait 结果返回，
 * 而是按 aside 注入（可中断 wait 会提前结束）——功能上等价。
 */
import type { QqLogger } from "./log";
import type { PeerRegistry } from "./peers";

/** 宿主 AgentSession 上我们用到的面。 */
interface IrcDeliverySession {
	deliverIrcMessage?(message: {
		id: string;
		from: string;
		to: string;
		body: string;
		ts: number;
		replyTo?: string;
	}): Promise<unknown>;
}

export interface InboundDelivery {
	/** IRC 消息 id（用 QQ 消息 id）。 */
	messageId: string;
	/** 发送方 peer id。 */
	from: string;
	body: string;
	ts: number;
	/** 被回复的 IRC 消息 id。 */
	replyTo?: string;
}

export interface HostSinkOptions {
	registry: PeerRegistry;
	mainAgentId: string;
	logger: QqLogger;
}

/**
 * 主会话尚未注册（headless/未启动）时返回 false，由调用方决定是丢弃还是重试；
 * 投递异常向上抛，让 channel 记日志。
 */
export function createHostSink(options: HostSinkOptions): (delivery: InboundDelivery) => Promise<boolean> {
	return async delivery => {
		const main = options.registry.get(options.mainAgentId);
		if (!main) {
			options.logger.warn("主 agent 未注册，QQ 消息丢弃", { from: delivery.from });
			return false;
		}
		// 结构性收窄：registry 的 session 字段是 unknown，这里按用到的面检查一次。
		const session = main.session;
		if (!session || typeof session !== "object" || !("deliverIrcMessage" in session)) {
			options.logger.warn("主会话不支持 IRC 投递，QQ 消息丢弃", { from: delivery.from });
			return false;
		}
		const deliver = session.deliverIrcMessage;
		if (typeof deliver !== "function") {
			options.logger.warn("主会话 IRC 投递接口异常，QQ 消息丢弃", { from: delivery.from });
			return false;
		}
		const bound: IrcDeliverySession = { deliverIrcMessage: deliver.bind(session) as IrcDeliverySession["deliverIrcMessage"] };
		await bound.deliverIrcMessage?.({
			id: delivery.messageId,
			from: delivery.from,
			to: options.mainAgentId,
			body: delivery.body,
			ts: delivery.ts,
			...(delivery.replyTo ? { replyTo: delivery.replyTo } : {}),
		});
		return true;
	};
}
