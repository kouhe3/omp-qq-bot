/**
 * 入站 QQ 消息 → IRC 消息正文。
 *
 * 正文会被宿主渲染成 `irc:incoming` 卡片，并由 irc-incoming 模板提示模型
 * 用 `write agent://<from>` 回复；因此这里只需要把「谁说的、说了什么、
 * 引用了什么、带了什么附件、群里前文是什么」讲清楚。
 */
import { shortenId } from "./peer-id";
import type { InboundEvent } from "./types";

/** 单条 IRC 正文上限；超出截断并注明，避免长文把上下文吃光。 */
const MAX_BODY_CHARS = 8_000;

export function formatInboundBody(event: InboundEvent, maxHistory: number): string {
	const lines: string[] = [];
	const who =
		event.scope === "group"
			? `[群 ${shortenId(event.targetId)} · 成员 ${event.senderName ?? shortenId(event.senderId)}]`
			: `[私聊 ${shortenId(event.targetId)}]`;
	lines.push(`${who} ${event.content.trim()}`);

	if (event.quote?.trim()) lines.push("", `引用消息：${event.quote.trim()}`);

	for (const attachment of event.attachments ?? []) {
		const label = attachment.contentType.startsWith("image")
			? "图片"
			: attachment.contentType.startsWith("video")
				? "视频"
				: attachment.contentType.startsWith("audio") || attachment.contentType.includes("silk")
					? "语音"
					: "文件";
		const asr = attachment.asrText?.trim() ? ` ASR: ${attachment.asrText.trim()}` : "";
		const name = attachment.filename ? ` ${attachment.filename}` : "";
		lines.push("", `[${label}${name}]${asr}`, attachment.url);
	}

	const history = (event.history ?? []).slice(-maxHistory);
	if (history.length > 0) {
		lines.push("", `[群内最近 ${history.length} 条]`);
		for (const entry of history) {
			lines.push(`- ${entry.senderName ?? shortenId(entry.senderId)}: ${entry.content.replace(/\s+/g, " ").trim()}`);
		}
	}

	const body = lines.join("\n").trim();
	return body.length <= MAX_BODY_CHARS ? body : `${body.slice(0, MAX_BODY_CHARS)}\n…（内容过长已截断）`;
}
