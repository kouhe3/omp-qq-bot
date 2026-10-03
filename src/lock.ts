/**
 * 单实例锁：同一台机器上只允许一个 omp 进程连 QQ 网关。
 *
 * 为什么必须有：QQ 开放平台不要求分片，多个进程用同一个 AppID/Secret 各建一条 WS
 * 就会**各自**收到同一条消息、各自唤起一轮、各自回复；而且 SDK 的 msg_seq 计数是
 * 进程内的，两个进程会用相同的 `msg_id + msg_seq` 发送，平台规定这种重复发送会失败。
 * peer 列表文件也会被互相覆盖。本机的每个顶层 omp 会话都是 `kind: "main"`，都会走到
 * 启动分支，所以这不是理论问题。
 *
 * 实现：`<agentDir>/qqbot.lock/` 目录 + `meta.json`。
 * - 用 `mkdirSync` 的原子性决出唯一持有者（EEXIST = 已被占）；
 * - `meta.json` 记 pid / host / updatedAt，持有者按心跳刷新 updatedAt（同时刷新锁目录 mtime）；
 * - 接管条件：`QQBOT_FORCE=1`，或持有者 pid 已死，或 updatedAt 超时（进程被 SIGKILL）。
 *
 * 心跳兜底：`mkdir` 成功到 `meta.json` 落盘之间读不到持有者。此时不能判「元数据损坏 → 接管」，
 * 否则两个进程会同时判定自己赢（各自连网关、各自回消息；e2e:lock 撞到过）。读不到 meta 时
 * 用**锁目录 mtime** 当心跳：创建者刚 mkdir 完 → 新鲜 → 不接管；真的坏了（目录也旧）→ 超时后接管。
 */
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { QqLogger } from "./log";

export interface LockHolder {
	pid: number;
	host: string;
	startedAt: number;
	updatedAt: number;
}

export interface BotLock {
	/** 本进程是否持有锁（false = 只读旁观，不连网关）。 */
	readonly owned: boolean;
	/** 未持有时是谁占着。 */
	readonly holder?: LockHolder;
	readonly file: string;
	/** 心跳刷新；持有者必须周期性调用，否则会被别的进程判为僵死并接管。 */
	touch(): void;
	/** 释放锁（幂等）。 */
	release(): void;
}

export interface AcquireLockOptions {
	/** 锁目录路径（`<agentDir>/qqbot.lock`）。 */
	file: string;
	logger: QqLogger;
	/** 强行接管（`QQBOT_FORCE=1`）。 */
	force?: boolean;
	/** updatedAt 超过该时长视为僵死，默认 90s。 */
	staleMs?: number;
	now?: () => number;
	hostname?: string;
}

const DEFAULT_STALE_MS = 90_000;

function isProcessAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM = 进程存在但属于别的用户；ESRCH = 不存在。
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

/** 读出持有者信息；文件缺失/半写坏掉都返回 undefined（调用方改用锁目录 mtime 兜底判心跳）。 */
function readHolder(metaPath: string): LockHolder | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(metaPath, "utf8"));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	if (!("pid" in parsed) || typeof parsed.pid !== "number") return undefined;
	if (!("host" in parsed) || typeof parsed.host !== "string") return undefined;
	const startedAt = "startedAt" in parsed && typeof parsed.startedAt === "number" ? parsed.startedAt : 0;
	const updatedAt = "updatedAt" in parsed && typeof parsed.updatedAt === "number" ? parsed.updatedAt : startedAt;
	return { pid: parsed.pid, host: parsed.host, startedAt, updatedAt };
}

/** 锁目录 mtime：`meta.json` 读不到时的兜底心跳（创建者 mkdir 完就有，持有者 touch 时刷新）。 */
function dirHeartbeat(file: string): number | undefined {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return undefined;
	}
}

/**
 * 只读看一眼：锁现在被谁**有效**持有（没人 / 持有者进程已死 / 心跳超时 → undefined）。
 * 只看 `meta.json`，不写文件系统、也不做兜底等待（给状态栏轮询用，10s 一次，不能阻塞）。
 * 因此它与 {@link acquireBotLock} 的接管判定**有一处不同**：meta 读不到时这里如实回
 * 「没有有效持有者」，而 acquire 会用锁目录 mtime 兜底、先不接管（见文件头）。
 */
export function peekBotLock(options: Omit<AcquireLockOptions, "logger" | "force">): LockHolder | undefined {
	const now = options.now ?? (() => Date.now());
	const hostname = options.hostname ?? os.hostname();
	const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
	const existing = readHolder(path.join(options.file, "meta.json"));
	if (existing === undefined) return undefined;
	if (existing.pid === process.pid) return existing;
	// 别的机器占着（共享 agentDir）：本进程永远接管不了，如实展示。
	if (existing.host !== hostname) return existing;
	if (!isProcessAlive(existing.pid)) return undefined;
	if (now() - existing.updatedAt > staleMs) return undefined;
	return existing;
}

export function acquireBotLock(options: AcquireLockOptions): BotLock {
	const { file, logger } = options;
	const now = options.now ?? (() => Date.now());
	const hostname = options.hostname ?? os.hostname();
	const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
	const metaPath = path.join(file, "meta.json");
	let held = false;

	const write = (startedAt: number): void => {
		const holder: LockHolder = { pid: process.pid, host: hostname, startedAt, updatedAt: now() };
		writeFileSync(metaPath, JSON.stringify(holder, null, "\t"), "utf8");
	};

	const create = (startedAt: number): boolean => {
		try {
			// mkdir 是原子的：EEXIST 表示已被别的进程占住。
			mkdirSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
		write(startedAt);
		held = true;
		return true;
	};

	const startedAt = now();
	if (create(startedAt)) return lock(true, undefined);

	const existing = readHolder(metaPath);
	if (existing && existing.pid === process.pid) {
		// 同进程重复获取（多个会话实例）：复用，不重复抢。
		held = true;
		return lock(true, undefined);
	}

	const sameHost = existing === undefined || existing.host === hostname;
	const dead = existing !== undefined && sameHost && !isProcessAlive(existing.pid);
	// meta 读不到就拿锁目录 mtime 当心跳：创建窗口内（新鲜）不接管，真坏了（旧）才接管。
	const heartbeat = existing?.updatedAt ?? dirHeartbeat(file);
	// 别的机器持有的（共享 agentDir）永远不按超时接管：我们查不到它的进程，也无从刷心跳。
	const expired = sameHost && heartbeat !== undefined && now() - heartbeat > staleMs;
	// 连锁目录都 stat 不到（刚被 release 掉）：按不可读处理，直接抢。
	const unreadable = heartbeat === undefined;
	if (options.force || dead || expired || unreadable) {
		logger.warn("接管 QQ 单实例锁", {
			reason: options.force
				? "force"
				: dead
					? "持有者进程已退出"
					: existing === undefined
						? unreadable
							? "锁目录不可读"
							: "元数据不可读且目录心跳超时"
						: "心跳超时",
			holder: existing ? `${existing.pid}@${existing.host}` : "unknown",
		});
		rmSync(file, { recursive: true, force: true });
		if (create(startedAt)) return lock(true, undefined);
	}
	// 别的机器占着（共享 agentDir）或抢锁失败：本进程只旁观。
	return lock(false, existing);

	function lock(owned: boolean, holder: LockHolder | undefined): BotLock {
		return {
			owned,
			holder,
			file,
			touch: () => {
				if (!held) return;
				try {
					write(startedAt);
					// 顺带刷新锁目录 mtime：meta 读不到的旁观者靠它判我们是否还活着。
					const stamp = new Date(now());
					utimesSync(file, stamp, stamp);
				} catch (error) {
					logger.warn("QQ 单实例锁心跳写入失败", { error: error instanceof Error ? error.message : String(error) });
				}
			},
			release: () => {
				if (!held) return;
				held = false;
				// 只删自己那份：期间被接管的话（force）不能把新持有者的锁删掉。
				const current = readHolder(metaPath);
				if (current && current.pid !== process.pid) return;
				rmSync(file, { recursive: true, force: true });
			},
		};
	}
}
