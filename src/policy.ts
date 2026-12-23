/**
 * 入站准入策略（纯函数，便于单测）。
 *
 * 做两件事：群白名单与群 @ 门控。主动消息、频控等由 QQ 平台侧限制，
 * 这里不重复实现。
 *
 * 「记录」与「投递」分开：平台开启「接收所有消息」后，群里的每条消息都会
 * 下发（GROUP_MESSAGE_CREATE，见 QQ 官方文档）。白名单内、非空的群消息即使
 * 没 @ 机器人也要写进转录（`record: true`，附件 URL 留给 `qq log` 下载），
 * 但只有 @ 机器人（或 `requireMention: false`）才投递进会话（`accept: true`）。
 */
import type { QqBotConfig } from "./config";
import type { InboundEvent } from "./types";

export interface InboundDecision {
	/** 投递进宿主会话（触发斜杠命令/模型回合）。 */
	accept: boolean;
	/** 写入转录：accept 必记；未 @ 的群消息只记不投（旁听）。 */
	record: boolean;
	/** accept=false 时的原因（日志用）。 */
	reason?: string;
}

export function decideInbound(config: QqBotConfig, event: InboundEvent): InboundDecision {
	if (event.scope === "c2c") {
		const hasPayload = Boolean(event.content.trim() || event.attachments?.length || event.quote?.trim());
		return hasPayload ? { accept: true, record: true } : { accept: false, record: false, reason: "empty" };
	}
	if (config.groups !== "*") {
		const allowed = config.groups.some(group => group.toLowerCase() === event.targetId.toLowerCase());
		if (!allowed) return { accept: false, record: false, reason: `group ${event.targetId} 不在白名单` };
	}
	if (!event.content.trim() && !event.attachments?.length && !event.quote?.trim()) {
		return { accept: false, record: false, reason: "empty" };
	}
	if (config.requireMention && event.mentioned !== true) {
		return { accept: false, record: true, reason: "群聊未 @ 机器人" };
	}
	return { accept: true, record: true };
}
