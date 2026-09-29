/**
 * QQ 会话 ↔ IRC peer id 的编解码。
 *
 * peer id 会出现在 `agent://<id>`、`history://<id>` 里，因此必须满足：
 * - 不含 `:`（`agent://qq:c2c:x` 的 authority 会被 URL 解析成 host:port 并抛错）
 * - 不含 `/`、空格、控制字符（会被当路径分隔符或污染卡片渲染）
 * - 全小写（宿主对 `history://<id>` 做大小写不敏感回退，统一小写可避免歧义）
 *
 * 形式：`qq-<scope>-<sanitized target id>`，例如
 * `qq-c2c-a1b2c3d4e5f6` / `qq-group-0f1e2d3c4b5a`。
 */

import type { PeerScope } from "./types";

export const PEER_ID_PREFIX = "qq";

const ID_SAFE = /[^a-z0-9_-]/g;

/** 把 openid 收敛为 id 安全形式（PeerRecord 里仍保留原始 targetId）。 */
export function sanitizeIdPart(raw: string): string {
	return raw.trim().toLowerCase().replace(ID_SAFE, "-");
}

export function encodePeerId(scope: PeerScope, targetId: string): string {
	return `${PEER_ID_PREFIX}-${scope}-${sanitizeIdPart(targetId)}`;
}

export function decodePeerId(peerId: string): { scope: PeerScope; targetId: string } | undefined {
	const head = `${PEER_ID_PREFIX}-`;
	if (!peerId.startsWith(head)) return undefined;
	const rest = peerId.slice(head.length);
	const separator = rest.indexOf("-");
	if (separator <= 0) return undefined;
	const scope = rest.slice(0, separator);
	if (scope !== "c2c" && scope !== "group") return undefined;
	const targetId = rest.slice(separator + 1);
	if (!targetId) return undefined;
	return { scope, targetId };
}

/** 日志/显示用的短 id（openid 太长，卡片里放不下）。 */
export function shortenId(targetId: string, length = 8): string {
	return targetId.length <= length ? targetId : `${targetId.slice(0, length)}…`;
}

export function defaultDisplayName(scope: PeerScope, targetId: string): string {
	return scope === "c2c" ? `QQ私聊 ${shortenId(targetId)}` : `QQ群 ${shortenId(targetId)}`;
}
