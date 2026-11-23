/**
 * 入站幂等：同一份 QQ 消息被平台重推多次，只当一次处理。
 *
 * QQ 不保证 at-most-once：网络重试、重连重叠、断线后成批补投都会让同一条消息
 * 第二次到达（SDK 的 `messageFilter` 只覆盖 5 秒 / 最近的 1000 条，且状态在进程内、
 * 随 `start()` 重建）。实测里重放可以在几小时后作为一批到达，SDK 那道拦不住。
 *
 * 键取两样，命中任一即视为重复：
 * - `messageId`：同一条消息重推时 id 不变，这是首选身份；
 * - 内容指纹：`scope|targetId|senderId|timestamp|正文哈希`。有的重投会带新 id，
 *   但原始 `timestamp` 与正文不变；同一发送者、同一秒、同样正文的两条，语义上
 *   就是一条消息，合并掉是安全的。
 */
import { createHash } from "node:crypto";
import type { InboundEvent } from "./types";

export interface InboundDedupeOptions {
	/** 记录保留时长，默认 24 小时（覆盖「几小时后成批补投」）。 */
	ttlMs?: number;
	/** 最多记多少条，超出后丢最旧的，默认 4096。 */
	maxEntries?: number;
	/** 时钟注入（测试用）。 */
	now?: () => number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 4096;

/** 一条入站的两个去重键：id 与内容指纹。 */
export function inboundKeys(event: InboundEvent): string[] {
	const keys: string[] = [];
	const id = event.messageId.trim();
	if (id) keys.push(`id:${id}`);
	const digest = createHash("sha1").update(event.content).digest("hex");
	keys.push(`body:${event.scope}:${event.targetId}:${event.senderId}:${event.timestamp}:${digest}`);
	return keys;
}

export class InboundDedupe {
	readonly #ttlMs: number;
	readonly #maxEntries: number;
	readonly #now: () => number;
	/** 键 → 过期时刻（插入顺序即最旧顺序）。 */
	readonly #seen = new Map<string, number>();

	constructor(options: InboundDedupeOptions = {}) {
		this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
		this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		this.#now = options.now ?? Date.now;
	}

	get size(): number {
		return this.#seen.size;
	}

	/** 第一次见到这条消息返回 true；重复（任一键仍在有效期内）返回 false。 */
	accept(event: InboundEvent): boolean {
		const now = this.#now();
		const keys = inboundKeys(event);
		if (keys.some(key => (this.#seen.get(key) ?? 0) > now)) return false;
		const expiresAt = now + this.#ttlMs;
		for (const key of keys) this.#seen.set(key, expiresAt);
		this.#evict();
		return true;
	}

	#evict(): void {
		const now = this.#now();
		// 先清过期（Map 按插入顺序，过期项集中在头部），再把容量压回上限。
		for (const [key, expiresAt] of this.#seen) {
			if (expiresAt > now) break;
			this.#seen.delete(key);
		}
		while (this.#seen.size > this.#maxEntries) {
			const oldest = this.#seen.keys().next();
			if (oldest.done) return;
			this.#seen.delete(oldest.value);
		}
	}
}