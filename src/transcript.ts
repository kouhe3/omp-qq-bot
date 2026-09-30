/**
 * 每个 QQ 会话一份「宿主会话文件格式」的转录。
 *
 * 目的：主会话里的 irc 卡片正文有上限（`inbound-text.ts` 的 `MAX_BODY_CHARS`），
 * 长消息看不全；这份文件保留**原文**，供 `/qq log`（人）、`qq log`（模型）与
 * Agent Hub 的转录视图（读 `sessionFile`）使用。
 *
 * 格式（对着真实会话文件抄的）：
 *   {"type":"session","version":3,"id":"…","timestamp":"…","cwd":"…"}      ← 首行必须是合法 header
 *   {"type":"message","id":"…","parentId":"…","timestamp":"…","message":{…}}
 * 首行 header 不能省：宿主的 `loadWithKnownSize` 对 header 非法的文件会把 entries 当空
 * （`session-loader.ts:104`）。
 *
 * 取舍（安全审查 SEC-002/SEC-005 的对策）：
 * - 单文件超过 {@link MAX_TRANSCRIPT_BYTES} 就轮转：保留最后 {@link KEEP_TRANSCRIPT_BYTES}
 *   字节内的完整行 + 重写 header（滚动窗口，磁盘与读取成本有界）。
 * - `tail()` 只从文件尾读一段，不做全量 `readFileSync`。
 * - 落盘的是原文；**显示**前必须过 `stripControl`（见 src/sanitize.ts）。
 * - 文件名直接由 peerId 派生：`encodePeerId` 的映射是有损的（非 `[a-z0-9_-]` 全变 `-`），
 *   所以理论上两个不同 targetId 可能落到同一份转录。真实 QQ openid 是十六进制/字母数字，
 *   撞不上；mock/自造 id 才可能（安全审查 SEC-004 已评估，属有意取舍）。
 */
import { appendFileSync, mkdirSync, openSync, closeSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { QqLogger } from "./log";
import { stripControl } from "./sanitize";

/** 一条要进转录的消息（QQ 收到的原文 / 我们发出去的回话）。 */
export interface TranscriptEntry {
	role: "user" | "assistant";
	/** 完整正文：**不要**传截断过的卡片正文。 */
	text: string;
	/** epoch ms；缺省取当前时间。 */
	ts?: number;
	/** 群聊里发言的成员名（写进署名，与卡片口径一致）。 */
	senderName?: string;
}

/** 单文件上限：超过就轮转成「最后 KEEP 字节」的滚动窗口。 */
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
/** 轮转后保留的尾部字节数。 */
const KEEP_TRANSCRIPT_BYTES = 512 * 1024;
/** `tail()` 一次最多从文件尾读多少字节。 */
const TAIL_READ_BYTES = 256 * 1024;

/** 生成短 id（宿主用 8 位十六进制；这里够区分即可）。 */
function entryId(): string {
	return Math.floor(Math.random() * 0xffffffff)
		.toString(16)
		.padStart(8, "0");
}

/** header 的 id 由 peerId 决定：进程重启后 parentId 链依然接得上。 */
function headerId(peerId: string): string {
	return `qq-${peerId}`;
}

function headerLine(peerId: string, dir: string, ts: number): string {
	return `${JSON.stringify({
		type: "session",
		version: 3,
		id: headerId(peerId),
		timestamp: new Date(ts).toISOString(),
		cwd: dir,
		title: `QQ ${peerId}`,
	})}\n`;
}

export class PeerTranscripts {
	readonly #dir: string;
	readonly #logger?: QqLogger;
	/** peerId → 上一条条目 id，用来串 parentId 链（进程内记忆，重启后退回 header id）。 */
	readonly #lastEntry = new Map<string, string>();

	constructor(dir: string, logger?: QqLogger) {
		this.#dir = dir;
		this.#logger = logger;
	}

	/** Hub 转录视图要的路径（peer 注册时挂到 `sessionFile`）。 */
	pathFor(peerId: string): string {
		return path.join(this.#dir, `${peerId}.jsonl`);
	}

	/** 追加一条；文件为空时先落 header；超过上限则先轮转。写失败只记日志。 */
	record(peerId: string, entry: TranscriptEntry): void {
		const file = this.pathFor(peerId);
		const ts = entry.ts ?? Date.now();
		try {
			// POSIX：目录 0700 / 文件 0600（转录含群聊他人发言）；Windows 忽略 mode。
			mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
			// header 是否存在按**文件状态**判断，不按进程内记忆：重启后不能往文件中间再插一行 header。
			const empty = this.#size(file) === 0;
			if (empty) appendFileSync(file, headerLine(peerId, this.#dir, ts), { encoding: "utf8", mode: 0o600 });
			else if (this.#size(file) > MAX_TRANSCRIPT_BYTES) this.#rotate(file, peerId, ts);

			const parentId = this.#lastEntry.get(peerId) ?? headerId(peerId);
			const id = entryId();
			const text = entry.senderName ? `${entry.senderName}: ${entry.text}` : entry.text;
			const message =
				entry.role === "user"
					? { role: "user", content: [{ type: "text", text }], attribution: "user", timestamp: ts }
					: {
							role: "assistant",
							content: [{ type: "text", text }],
							model: "qq",
							provider: "qq",
							// usage 必须**写全**（含 cost）：宿主转录渲染管线（`omp render` 与 Agent Hub 的
							// fullscreen 转录视图共用 ChatTranscriptBuilder）不兼容别的形状——实测
							// ① 省略 usage → Hub 视图在 chat-transcript-builder.ts:428 读
							//    `message.usage.cacheRead` 抛错（`omp render` 因消息被归一化而侥幸能跑）；
							// ② usage 存在但缺 cost → 两条路都在 usage-row.ts:74 读 `usage.cost.total`
							//    抛 `TypeError: undefined is not an object`，视图起不来。
							// 渠道正文没有 token 计费口径，所以写零成本 usage。
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: ts,
						};
			appendFileSync(
				file,
				`${JSON.stringify({ type: "message", id, parentId, timestamp: new Date(ts).toISOString(), message })}\n`,
				{ encoding: "utf8", mode: 0o600 },
			);
			this.#lastEntry.set(peerId, id);
		} catch (error) {
			// 落盘失败不影响收发（catch 在投递之前）；但必须留下线索，否则会跟「真没消息」混淆。
			this.#logger?.warn("QQ 转录写入失败", {
				peerId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * 读最近 `limit` 条（旧 → 新），给 `/qq log` 与 `qq log` 用；没有文件时返回空数组。
	 * 只从文件尾读 {@link TAIL_READ_BYTES}：与文件体积无关，够覆盖 limit ≤ 50 的请求。
	 */
	tail(peerId: string, limit: number): TranscriptEntry[] {
		const file = this.pathFor(peerId);
		let text: string;
		try {
			const size = this.#size(file);
			if (size === 0) return [];
			const offset = Math.max(0, size - TAIL_READ_BYTES);
			const length = size - offset;
			const buffer = Buffer.allocUnsafe(length);
			const handle = openSync(file, "r");
			try {
				readSync(handle, buffer, 0, length, offset);
			} finally {
				closeSync(handle);
			}
			text = buffer.toString("utf8");
			// 从中间切进来的那半行丢掉（offset>0 时第一行不完整）。
			if (offset > 0) text = text.slice(text.indexOf("\n") + 1);
		} catch (error) {
			this.#logger?.warn("QQ 转录读取失败", {
				peerId,
				error: error instanceof Error ? error.message : String(error),
			});
			return [];
		}
		const out: TranscriptEntry[] = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue; // 半写坏掉的行跳过
			}
			if (!parsed || typeof parsed !== "object" || !("type" in parsed) || parsed.type !== "message") continue;
			const message = "message" in parsed ? parsed.message : undefined;
			if (!message || typeof message !== "object") continue;
			const role = "role" in message && message.role === "assistant" ? "assistant" : "user";
			const content = "content" in message && Array.isArray(message.content) ? message.content : [];
			const block = content.find(
				(entry: unknown) => entry !== null && typeof entry === "object" && "type" in entry && entry.type === "text",
			);
			const body =
				block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : "";
			if (!body) continue;
			const ts =
				"timestamp" in message && typeof message.timestamp === "number"
					? message.timestamp
					: "timestamp" in parsed && typeof parsed.timestamp === "string"
						? Date.parse(parsed.timestamp)
						: undefined;
			out.push({ role, text: body, ...(ts !== undefined && Number.isFinite(ts) ? { ts } : {}) });
		}
		return out.slice(-Math.max(1, limit));
	}

	#size(file: string): number {
		try {
			return statSync(file).size;
		} catch {
			return 0;
		}
	}

	/** 超过上限：保留尾部完整行 + 重写 header（滚动窗口）。 */
	#rotate(file: string, peerId: string, ts: number): void {
		const size = this.#size(file);
		const offset = Math.max(0, size - KEEP_TRANSCRIPT_BYTES);
		const length = size - offset;
		const buffer = Buffer.allocUnsafe(length);
		const handle = openSync(file, "r");
		try {
			readSync(handle, buffer, 0, length, offset);
		} finally {
			closeSync(handle);
		}
		let keep = buffer.toString("utf8");
		keep = keep.slice(keep.indexOf("\n") + 1);
		writeFileSync(file, headerLine(peerId, this.#dir, ts) + keep, { encoding: "utf8", mode: 0o600 });
		this.#lastEntry.delete(peerId);
	}
}

/** 展示用：把转录条目渲染成一段文本（人看 TUI / 模型看工具结果共用一份格式）。 */
export interface TranscriptDigestOptions {
	/** 每条正文上限；超出只留头部并注明看文件。 */
	perEntry: number;
	/** 整段输出上限；超出只留文件路径。 */
	total: number;
}

export const DEFAULT_DIGEST: TranscriptDigestOptions = { perEntry: 2_000, total: 6_000 };

/** 逐行渲染最近若干条；**过 stripControl**（消息原文是不可信输入，见 src/sanitize.ts）。 */
export function formatTranscriptDigest(
	entries: readonly TranscriptEntry[],
	file: string,
	options: Partial<TranscriptDigestOptions> = {},
): string {
	const { perEntry, total } = { ...DEFAULT_DIGEST, ...options };
	const header = `最近 ${entries.length} 条（完整转录：${file}）`;
	if (entries.length === 0) return `还没有消息记录（文件：${file}）`;
	const body = entries.map(entry => {
		const who = entry.role === "assistant" ? "omp" : "qq";
		const text = stripControl(entry.text);
		const trimmed = text.length > perEntry ? `${text.slice(0, perEntry)}…（本条见文件）` : text;
		return `[${who}] ${trimmed}`;
	});
	const output = [header, ...body].join("\n");
	return output.length > total ? `${output.slice(0, total)}\n…（输出过长已截断，完整内容见文件：${file}）` : output;
}
