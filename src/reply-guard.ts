/**
 * 「模型以为自己回了、其实没回」的兜底。
 *
 * 为什么需要：QQ 不是 mailbox——入站是事件、出站必须显式调用发送 API。模型对
 * 渠道场景的惯例却是"把答案写在自己的输出里"，而宿主对 **主 agent** 不做任何代发
 * （`pi.sendMessage` 只是把入站消息放进上下文），于是这一轮跑完、对方什么都没收到，
 * 而模型以为自己答了。
 *
 * 这里的做法：一轮结束时检查「有入站、却没有任何出站」的 peer，然后按配置兜底：
 * - `remind`（默认）：注入一条 aside 提醒（同一个入站只提醒一次，避免 ping-pong）。
 *   这里故意不用入站的 `steer`：提醒发生在 `agent_end`，一轮已经结束、没有可打断的 run，
 *   而 `aside` 在空闲会话上一样会起一轮（宿主 `#dispatchCustomMessage`）；
 * - `relay`：直接把该轮最后一段助手文本发给对方（对方永远不至于收不到话）；
 * - `off`：只记日志。
 */

import type { QqLogger } from "./log";
export interface PendingReply {
	peerId: string;
	/** 待回复的那条入站消息 id。 */
	messageId: string;
	/** 入站时间（epoch ms）。 */
	at: number;
}

export class ReplyGuard {
	/** peerId → 待回复条目；同一 peer 只保留最近一条。 */
	readonly #pending = new Map<string, PendingReply>();
	/** 已提醒过一次的 peer，避免每轮都提醒同一个入站。 */
	readonly #reminded = new Set<string>();
	readonly #limit: number;
	readonly #now: () => number;

	constructor(options: { limit?: number; now?: () => number } = {}) {
		this.#limit = Math.max(1, options.limit ?? 100);
		this.#now = options.now ?? (() => Date.now());
	}

	/** 入站已投递给宿主：登记为待回复。 */
	markAwaitingReply(peerId: string, messageId: string): void {
		// 新入站把旧的待回复挤掉：只关心"最新一条有没有被回"。
		this.#pending.set(peerId, { peerId, messageId, at: this.#now() });
		this.#reminded.delete(peerId);
		while (this.#pending.size > this.#limit) {
			const oldest = this.#pending.keys().next().value;
			if (oldest === undefined) break;
			this.#pending.delete(oldest);
			this.#reminded.delete(oldest);
		}
	}

	/** 该 peer 已有出站：清掉待回复（无论回的是哪条入站）。 */
	clear(peerId: string): void {
		this.#pending.delete(peerId);
		this.#reminded.delete(peerId);
	}

	/** 取走还没提醒过的待回复（agent_end 时调用；随后用 putBackReminded 归还）。 */
	takeForReminder(): PendingReply[] {
		const due: PendingReply[] = [];
		for (const [peerId, entry] of [...this.#pending]) {
			if (this.#reminded.has(peerId)) continue;
			due.push(entry);
			this.#pending.delete(peerId);
		}
		return due;
	}

	/** 取走全部待回复，不标记（`relay` 模式用：直接代发然后丢弃）。 */
	takeAll(): PendingReply[] {
		const all = [...this.#pending.values()];
		this.#pending.clear();
		this.#reminded.clear();
		return all;
	}

	/** 归还已提醒过的条目：同一个入站不会提醒第二次。 */
	putBackReminded(entries: readonly PendingReply[]): void {
		for (const entry of entries) {
			this.#pending.set(entry.peerId, entry);
			this.#reminded.add(entry.peerId);
		}
	}

	size(): number {
		return this.#pending.size;
	}

	pendingPeers(): string[] {
		return [...this.#pending.keys()];
	}
}

/**
 * 从 `agent_end.messages` 里取最后一段助手正文（relay 模式用）。
 * 只认 assistant 的 text 块；纯工具调用轮（没有正文）返回 undefined。
 */
export function lastAssistantText(messages: readonly unknown[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") continue;
		if (!("content" in message)) continue;
		const content = message.content;
		if (typeof content === "string") {
			const trimmed = content.trim();
			if (trimmed) return trimmed;
			continue;
		}
		if (!Array.isArray(content)) continue;
		const text = content
			.flatMap(part => {
				if (!part || typeof part !== "object") return [];
				if (!("type" in part) || part.type !== "text") return [];
				if (!("text" in part) || typeof part.text !== "string") return [];
				return [part.text];
			})
			.join("\n")
			.trim();
		if (text) return text;
	}
	return undefined;
}

/** 兜底执行结果（测试与日志共用）。 */

export type ReplyFallbackOutcome = "relayed" | "reminded" | "logged" | "none";

export interface ReplyFallbackDeps {
	mode: "remind" | "relay" | "off";
	guard: ReplyGuard;
	/** 把正文发给某个 peer（peer 不存在时实现方跳过）。 */
	sendText(peerId: string, text: string): Promise<void>;
	/** remind 模式的通知注入。 */
	notify(content: string): void;
	logger: QqLogger;
}

/**
 * 一轮结束时的兜底（在 agent_end 且 `willContinue !== true` 时调用）。
 *
 * - `relay`：把该轮最后一段助手正文代发给所有还在等的 peer；
 * - `remind`：注入一条提醒（同一个入站只提醒一次）；
 * - `off`：只记日志。
 */
export async function runReplyFallback(
	deps: ReplyFallbackDeps,
	replyText: string | undefined,
): Promise<ReplyFallbackOutcome> {
	if (deps.mode === "relay") {
		const pending = deps.guard.takeAll();
		if (pending.length === 0) return "none";
		if (!replyText) {
			deps.logger.warn("QQ 兜底代发：本轮没有可发的助手正文", { peers: pending.map(entry => entry.peerId) });
			return "logged";
		}
		let relayed = false;
		for (const entry of pending) {
			try {
				await deps.sendText(entry.peerId, replyText);
				relayed = true;
				deps.logger.info("QQ 兜底代发：模型没显式回复，已把本轮正文发给对方", { peer: entry.peerId });
			} catch (error) {
				deps.logger.warn("QQ 兜底代发失败", {
					peer: entry.peerId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return relayed ? "relayed" : "logged";
	}
	if (deps.mode === "off") {
		const pending = deps.guard.takeAll();
		if (pending.length === 0) return "none";
		deps.logger.warn("QQ 一轮结束但对方没收到回复（replyFallback=off，不干预）", {
			peers: pending.map(entry => entry.peerId),
		});
		return "logged";
	}
	// remind：同一个入站只提醒一次，避免模型与提醒互相 ping-pong。
	const due = deps.guard.takeForReminder();
	if (due.length === 0) return "none";
	deps.guard.putBackReminded(due);
	const peers = due.map(entry => `\`${entry.peerId}\``).join("、");
	deps.notify(
		`${peers} 还在等你回话，而这一轮没有任何内容发出去（你以为答了，对方其实没收到）。\n` +
			`请用 qq 工具（{"action":"send","peer":"<peer id>","text":"<正文>"}）把答复发出去；确实不需要回复时明说理由再结束。`,
	);
	return "reminded";
}
