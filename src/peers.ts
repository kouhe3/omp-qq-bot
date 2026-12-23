/**
 * 已知 QQ 会话目录（内存表 + 落盘快照）。
 *
 * QQ 会话**不是** omp 的子会话，也不注册进 AgentRegistry：上游的 IRC peer 面
 * 是给 omp 内部 agent 之间通信用，不是给外部渠道准备的（拿它当渠道端点会踩
 * IrcBus 广播、Agent Hub 聚焦、`history://` 语义等一堆不是为渠道设计的路径）。
 * 渠道进出全部走自己的门面：入站 → 主会话 `pi.sendMessage`，出站 → `qq` 工具 /
 * `/qq send` 命令。
 *
 * 于是这个目录只做三件事：
 * - 记住「见过哪些会话」（openid、别名、最近一条入站消息 id 用于 QQ 被动回复窗口）；
 * - 把引用（peer id / openid / 别名）解析回会话，供工具与命令使用；
 * - 快照进 `<stateDir>/qqbot-peers.json`，进程重启后 id 与别名不变。
 */
import { defaultDisplayName, encodePeerId } from "./peer-id";
import { stripControl } from "./sanitize";
import type { InboundEvent, PeerScope } from "./types";

export interface PeerRecord {
	id: string;
	scope: PeerScope;
	/** QQ openid（原始大小写）。 */
	targetId: string;
	displayName: string;
	/** 用户/模型设置的别名，覆盖 displayName 显示。 */
	alias?: string;
	/** epoch ms，最后一次收发。 */
	lastSeen: number;
	/** 最近一条入站消息 id：出站时用它走 QQ 被动回复窗口。 */
	lastMsgId?: string;
}

/**
 * peer 的一行人话。**TUI 的 `/qq list`、QQ 侧 `/list`、工具的 `qq list` 共用这一份**——
 * 之前两处各写一遍，字段已经漂了（一边有 scope、另一边有 lastSeen）。
 *
 * 回来前过 `stripControl`：别名可以由 QQ 侧 `/alias`、模型 `qq alias`、或 TUI 设置，
 * 而这一行会被 `ctx.ui.notify` 原样打进运维者终端（那条路径不转义，见 src/sanitize.ts
 * 的 SEC-001）。别名里的 ESC/OSC 能让对方操纵终端（改标题、OSC 52 写剪贴板、伪造输出行）。
 */
export function describePeer(peer: PeerRecord): string {
	const scope = peer.scope === "c2c" ? "私聊" : "群";
	const alias = peer.alias ? `（${peer.alias}）` : "";
	const when = new Date(peer.lastSeen).toISOString().replace("T", " ").slice(0, 16);
	return stripControl(`${peer.id} ${scope}${alias} · 最近活跃 ${when}`);
}

export interface PeerDirectoryOptions {
	/** peer 上限，超出按 lastSeen 淘汰。 */
	limit: number;
	/** 目录变化（新增/淘汰/别名）时回调，用于持久化。 */
	onChange?: () => void;
	now?: () => number;
}

export interface PeerEnsureOptions {
	/**
	 * 旁听消息（群未 @ 机器人）只登记会话，不把这次入站当出站凭据：
	 * 不更新已有 peer 的 lastSeen、不覆盖 lastMsgId（否则被动回复会用到
	 * 消息范围外/过期的 msg_id）。新建时也不写 lastMsgId。
	 */
	passive?: boolean;
}

export class PeerDirectory {
	readonly #options: PeerDirectoryOptions;
	readonly #peers = new Map<string, PeerRecord>();

	constructor(options: PeerDirectoryOptions) {
		this.#options = options;
	}

	#now(): number {
		return this.#options.now?.() ?? Date.now();
	}

	/** 入站消息带来的会话：不存在就登记，存在就刷新活跃时间。 */
	ensure(
		event: Pick<InboundEvent, "scope" | "targetId" | "messageId" | "timestamp">,
		options: PeerEnsureOptions = {},
	): PeerRecord {
		const id = encodePeerId(event.scope, event.targetId);
		const existing = this.#peers.get(id);
		if (existing) {
			if (options.passive) return existing;
			existing.targetId = event.targetId;
			existing.lastSeen = event.timestamp;
			existing.lastMsgId = event.messageId;
			this.#evictOverflow(existing);
			this.#options.onChange?.();
			return existing;
		}
		const record: PeerRecord = {
			id,
			scope: event.scope,
			targetId: event.targetId,
			displayName: defaultDisplayName(event.scope, event.targetId),
			lastSeen: event.timestamp,
			...(options.passive ? {} : { lastMsgId: event.messageId }),
		};
		this.#peers.set(id, record);
		this.#evictOverflow(record);
		this.#options.onChange?.();
		return record;
	}

	/** 持久化恢复/测试注入：直接登记一条已知 peer。 */
	remember(record: PeerRecord): void {
		if (this.#peers.has(record.id)) return;
		this.#peers.set(record.id, record);
		this.#evictOverflow(record);
	}

	#evictOverflow(keep: PeerRecord): void {
		const limit = Math.max(1, this.#options.limit);
		if (this.#peers.size <= limit) return;
		const victims = [...this.#peers.values()]
			.filter(peer => peer.id !== keep.id)
			.sort((a, b) => a.lastSeen - b.lastSeen)
			.slice(0, this.#peers.size - limit);
		for (const victim of victims) this.forget(victim.id, false);
	}

	/** 移除一个 peer；`notify=false` 用于批量清理。 */
	forget(id: string, notify = true): boolean {
		if (!this.#peers.delete(id)) return false;
		if (notify) this.#options.onChange?.();
		return true;
	}

	/** 刷新活跃时间与最近入站消息 id（出站回复用）。 */
	touch(id: string, messageId?: string): void {
		const record = this.#peers.get(id);
		if (!record) return;
		record.lastSeen = this.#now();
		if (messageId) record.lastMsgId = messageId;
		this.#options.onChange?.();
	}

	get(id: string): PeerRecord | undefined {
		return this.#peers.get(id);
	}

	/**
	 * 模型/用户给的引用 → peer：支持 peer id、别名、显示名、原始 openid，
	 * 全部大小写不敏感。
	 */
	resolve(reference: string): PeerRecord | undefined {
		const needle = reference.trim().toLowerCase();
		if (!needle) return undefined;
		for (const record of this.#peers.values()) {
			if (record.id === needle || record.targetId.toLowerCase() === needle) return record;
			if (record.alias?.toLowerCase() === needle || record.displayName.toLowerCase() === needle) return record;
		}
		return undefined;
	}

	alias(id: string, name: string): boolean {
		const record = this.#peers.get(id);
		if (!record) return false;
		record.alias = name.trim() || undefined;
		this.#options.onChange?.();
		return true;
	}

	list(): PeerRecord[] {
		return [...this.#peers.values()].sort((a, b) => b.lastSeen - a.lastSeen);
	}

	/**
	 * 全部移除（shutdown / restart 用），不触发 onChange：持久化快照应当保留它们
	 * ——调用方先 `serialize()` 再 `clear()`，否则最后一次落盘会写成空表。
	 */
	clear(): void {
		this.#peers.clear();
	}

	/** 持久化快照：按最近活跃排序并裁剪到上限。 */
	serialize(): { version: 1; peers: PeerRecord[] } {
		return { version: 1, peers: this.list().slice(0, Math.max(1, this.#options.limit)) };
	}

	/** 读取持久化快照；字段缺失/类型不符的条目直接丢弃。 */
	restore(data: unknown): number {
		if (!data || typeof data !== "object" || !("peers" in data)) return 0;
		const peers = data.peers;
		if (!Array.isArray(peers)) return 0;
		let restored = 0;
		for (const entry of peers) {
			const record = readPersistedPeer(entry, this.#now());
			if (!record) continue;
			this.remember(record);
			restored += 1;
		}
		return restored;
	}
}

/** 持久化条目 → PeerRecord；任何字段不符就整条丢弃（openid 丢了也没法回消息）。 */
function readPersistedPeer(entry: unknown, now: number): PeerRecord | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	if (!("id" in entry) || typeof entry.id !== "string") return undefined;
	if (!("targetId" in entry) || typeof entry.targetId !== "string") return undefined;
	if (!("scope" in entry) || (entry.scope !== "c2c" && entry.scope !== "group")) return undefined;
	// id 必须与 targetId/scope 自洽，否则回消息会打到错的会话。
	if (encodePeerId(entry.scope, entry.targetId) !== entry.id) return undefined;
	const displayName = "displayName" in entry && typeof entry.displayName === "string" ? entry.displayName : undefined;
	const alias = "alias" in entry && typeof entry.alias === "string" ? entry.alias : undefined;
	const lastSeen = "lastSeen" in entry && typeof entry.lastSeen === "number" ? entry.lastSeen : now;
	const lastMsgId = "lastMsgId" in entry && typeof entry.lastMsgId === "string" ? entry.lastMsgId : undefined;
	return {
		id: entry.id,
		scope: entry.scope,
		targetId: entry.targetId,
		displayName: displayName ?? defaultDisplayName(entry.scope, entry.targetId),
		alias,
		lastSeen,
		...(lastMsgId ? { lastMsgId } : {}),
	};
}
