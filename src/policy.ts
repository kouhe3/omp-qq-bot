/**
 * 入站准入策略（纯函数，便于单测）。
 *
 * 只做两件事：群白名单与群 @ 门控。主动消息、频控等由 QQ 平台侧限制，
 * 这里不重复实现。
 */
import type { QqBotConfig } from "./config";
import type { InboundEvent } from "./types";

export interface InboundDecision {
	accept: boolean;
	/** accept=false 时的原因（日志用）。 */
	reason?: string;
}

export function decideInbound(config: QqBotConfig, event: InboundEvent): InboundDecision {
	if (event.scope === "c2c") {
		return event.content.trim() || event.attachments?.length ? { accept: true } : { accept: false, reason: "empty" };
	}
	if (config.groups !== "*") {
		const allowed = config.groups.some(group => group.toLowerCase() === event.targetId.toLowerCase());
		if (!allowed) return { accept: false, reason: `group ${event.targetId} 不在白名单` };
	}
	if (config.requireMention && event.mentioned !== true) {
		return { accept: false, reason: "群聊未 @ 机器人" };
	}
	if (!event.content.trim() && !event.attachments?.length) {
		return { accept: false, reason: "empty" };
	}
	return { accept: true };
}
