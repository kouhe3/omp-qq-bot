/**
 * 入站 QQ 消息 → 注入宿主会话的正文。
 *
 * 这段正文既是模型看到的 `qq:incoming` 消息内容，也是人在 TUI 里看到的卡片正文，
 * 因此只讲清楚「谁说的、说了什么、引用了什么、带了什么附件、群里前文是什么」，
 * 并**明确给出回复方式**（渠道没有代发：模型必须显式调用 `qq` 工具，见
 * src/reply-guard.ts 的兜底）。净化（`stripControl`）在注入边界做一次，
 * 见 src/bridge.ts：这里的输出会进不做转义的 TUI 文本组件。
 */
import { encodePeerId, shortenId } from "./peer-id";
import type { InboundAttachment, InboundEvent } from "./types";

/** 正文上限；超出截断并注明，避免长文把上下文吃光。 */
const MAX_BODY_CHARS = 8_000;

/** 附件展示：`[类型 文件名] ASR` + 下一行 URL；卡片与转录共用同一口径。 */
function describeAttachment(attachment: InboundAttachment): [string, string] {
	const label = attachment.contentType.startsWith("image")
		? "图片"
		: attachment.contentType.startsWith("video")
			? "视频"
			: attachment.contentType.startsWith("audio") || attachment.contentType.includes("silk")
				? "语音"
				: "文件";
	const asr = attachment.asrText?.trim() ? ` ASR: ${attachment.asrText.trim()}` : "";
	const name = attachment.filename ? ` ${attachment.filename}` : "";
	return [`[${label}${name}]${asr}`, attachment.url];
}

/**
 * 转录落盘用的原文：正文 + 引用 + 附件（含下载 URL），不含群历史、卡片标识与回复指引。
 * 群全量消息（含未 @ 的旁听消息）用它留全量账；模型 `qq log` 靠附件 URL 回去下载。
 */
export function formatInboundTranscriptText(event: InboundEvent): string {
	const lines: string[] = [];
	if (event.content.trim()) lines.push(event.content.trim());
	if (event.quote?.trim()) {
		if (lines.length > 0) lines.push("");
		lines.push(`引用消息：${event.quote.trim()}`);
	}
	for (const attachment of event.attachments ?? []) {
		if (lines.length > 0) lines.push("");
		lines.push(...describeAttachment(attachment));
	}
	return lines.join("\n").trim();
}

export function formatInboundBody(event: InboundEvent, maxHistory: number): string {
	const lines: string[] = [];
	const who =
		event.scope === "group"
			? `[群 ${shortenId(event.targetId)} · 成员 ${event.senderName ?? shortenId(event.senderId)}]`
			: `[私聊 ${shortenId(event.targetId)}]`;
	lines.push(`${who} ${event.content.trim()}`);

	if (event.quote?.trim()) lines.push("", `引用消息：${event.quote.trim()}`);

	for (const attachment of event.attachments ?? []) {
		lines.push("", ...describeAttachment(attachment));
	}

	const history = (event.history ?? []).slice(-maxHistory);
	if (history.length > 0) {
		lines.push("", `[群内最近 ${history.length} 条]`);
		for (const entry of history) {
			lines.push(`- ${entry.senderName ?? shortenId(entry.senderId)}: ${entry.content.replace(/\s+/g, " ").trim()}`);
		}
	}

	const body = lines.join("\n").trim();
	const bounded = body.length <= MAX_BODY_CHARS ? body : `${body.slice(0, MAX_BODY_CHARS)}\n…（内容过长已截断）`;
	// 回复指引放在最后：正文可能被截断，指引不能。
	const peerRef = encodePeerId(event.scope, event.targetId);
	return `${bounded}\n\n回复：qq 工具 {"action":"send","peer":"${peerRef}","text":"<正文>"}`;
}
