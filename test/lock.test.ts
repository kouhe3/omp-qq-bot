import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { acquireBotLock, peekBotLock, type LockHolder } from "../src/lock";
import { silentLogger } from "../src/log";

function tempLockDir(): string {
	return path.join(mkdtempSync(path.join(os.tmpdir(), "qqbot-lock-")), "qqbot.lock");
}

/** 写一份「别人持有」的锁，模拟其它进程/僵死进程。 */
function seedHolder(file: string, holder: Partial<LockHolder>): void {
	mkdirSync(file, { recursive: true });
	const full: LockHolder = {
		pid: process.ppid,
		host: os.hostname(),
		startedAt: Date.now() - 1_000,
		updatedAt: Date.now(),
		...holder,
	};
	writeFileSync(path.join(file, "meta.json"), JSON.stringify(full, null, "\t"), "utf8");
}

/** 起一个子进程并等它退出，拿一个确定已死的 pid。 */
async function deadPid(): Promise<number> {
	const child = Bun.spawn([process.execPath, "-e", ""]);
	const pid = child.pid;
	await child.exited;
	return pid;
}

describe("acquireBotLock", () => {
	test("首个进程拿到锁并写出持有者信息", () => {
		const file = tempLockDir();
		const lock = acquireBotLock({ file, logger: silentLogger });
		expect(lock.owned).toBe(true);
		const holder = JSON.parse(readFileSync(path.join(file, "meta.json"), "utf8")) as LockHolder;
		expect(holder.pid).toBe(process.pid);
		expect(holder.host).toBe(os.hostname());
		lock.release();
		expect(existsSync(file)).toBe(false);
	});

	test("同进程重复获取视为已持有（多会话实例共享一个 runtime）", () => {
		const file = tempLockDir();
		const first = acquireBotLock({ file, logger: silentLogger });
		const second = acquireBotLock({ file, logger: silentLogger });
		expect(first.owned).toBe(true);
		expect(second.owned).toBe(true);
		second.release();
	});

	test("活着的持有者：不抢，报告占用者", () => {
		const file = tempLockDir();
		seedHolder(file, { pid: process.ppid });
		const lock = acquireBotLock({ file, logger: silentLogger });
		expect(lock.owned).toBe(false);
		expect(lock.holder?.pid).toBe(process.ppid);
		// 未持有者调 touch/release 不该动别人的锁。
		lock.touch();
		lock.release();
		expect(existsSync(file)).toBe(true);
	});

	test("持有者进程已退出：接管", async () => {
		const file = tempLockDir();
		seedHolder(file, { pid: await deadPid() });
		const lock = acquireBotLock({ file, logger: silentLogger });
		expect(lock.owned).toBe(true);
		expect((JSON.parse(readFileSync(path.join(file, "meta.json"), "utf8")) as LockHolder).pid).toBe(process.pid);
	});

	test("心跳超时（被 SIGKILL）：接管", () => {
		const file = tempLockDir();
		seedHolder(file, { updatedAt: Date.now() - 10 * 60_000 });
		expect(acquireBotLock({ file, logger: silentLogger, staleMs: 90_000 }).owned).toBe(true);
	});

	test("心跳未超时：不接管", () => {
		const file = tempLockDir();
		seedHolder(file, { updatedAt: Date.now() - 5_000 });
		expect(acquireBotLock({ file, logger: silentLogger, staleMs: 90_000 }).owned).toBe(false);
	});

	test("mkdir 完成但 meta 还没落盘（创建窗口）：不接管，也不删别人的锁", () => {
		const file = tempLockDir();
		// 模拟另一个进程刚抢到锁：目录在、meta.json 还没写出来。
		mkdirSync(file, { recursive: true });
		const lock = acquireBotLock({ file, logger: silentLogger });
		expect(lock.owned).toBe(false);
		expect(existsSync(file)).toBe(true);
	});

	test("元数据损坏但锁目录心跳新鲜（半写）：先不接管", () => {
		const file = tempLockDir();
		mkdirSync(file, { recursive: true });
		writeFileSync(path.join(file, "meta.json"), "{ 不是 json", "utf8");
		expect(acquireBotLock({ file, logger: silentLogger, staleMs: 90_000 }).owned).toBe(false);
	});

	test("元数据损坏且锁目录心跳超时：接管", () => {
		const file = tempLockDir();
		mkdirSync(file, { recursive: true });
		writeFileSync(path.join(file, "meta.json"), "{ 不是 json", "utf8");
		const old = new Date(Date.now() - 10 * 60_000);
		utimesSync(file, old, old);
		expect(acquireBotLock({ file, logger: silentLogger, staleMs: 90_000 }).owned).toBe(true);
	});

	test("别的机器持有（共享 agentDir）：不接管", () => {
		const file = tempLockDir();
		seedHolder(file, { host: "another-host", updatedAt: Date.now() - 10 * 60_000 });
		const lock = acquireBotLock({ file, logger: silentLogger });
		expect(lock.owned).toBe(false);
		expect(lock.holder?.host).toBe("another-host");
	});

	test("QQBOT_FORCE：强抢活着的持有者", () => {
		const file = tempLockDir();
		seedHolder(file, { pid: process.ppid });
		expect(acquireBotLock({ file, logger: silentLogger, force: true }).owned).toBe(true);
	});

	test("release 不删接管者的锁", () => {
		const file = tempLockDir();
		const lock = acquireBotLock({ file, logger: silentLogger });
		// 期间被别的进程强抢（meta 换成了别人）。
		seedHolder(file, { pid: process.ppid });
		lock.release();
		expect(existsSync(file)).toBe(true);
	});

	test("touch 刷新 updatedAt", () => {
		const file = tempLockDir();
		const now = Date.now();
		const lock = acquireBotLock({ file, logger: silentLogger, now: () => now });
		lock.touch();
		const holder = JSON.parse(readFileSync(path.join(file, "meta.json"), "utf8")) as LockHolder;
		expect(holder.updatedAt).toBe(now);
	});

	test("touch 顺带刷新锁目录 mtime（meta 读不到的旁观者靠它判心跳）", () => {
		const file = tempLockDir();
		const lock = acquireBotLock({ file, logger: silentLogger });
		const old = new Date(Date.now() - 10 * 60_000);
		utimesSync(file, old, old);
		lock.touch();
		expect(Date.now() - statSync(file).mtimeMs).toBeLessThan(5_000);
	});
});

describe("peekBotLock（状态栏用的只读判定）", () => {
	test("没人持有时返回 undefined", () => {
		expect(peekBotLock({ file: tempLockDir() })).toBeUndefined();
	});

	test("别人活着持有：如实返回", () => {
		const file = tempLockDir();
		seedHolder(file, { pid: process.ppid });
		expect(peekBotLock({ file })?.pid).toBe(process.ppid);
	});

	test("持有者进程已死：视为没人（可接手）", async () => {
		const file = tempLockDir();
		seedHolder(file, { pid: await deadPid() });
		expect(peekBotLock({ file })).toBeUndefined();
	});

	test("心跳超时：视为没人（可接手）", () => {
		const file = tempLockDir();
		const now = Date.now();
		seedHolder(file, { pid: process.ppid, updatedAt: now - 120_000 });
		expect(peekBotLock({ file, now: () => now })).toBeUndefined();
	});

	test("别的机器持有（共享 agentDir）：即使进程查不到也要如实展示", () => {
		const file = tempLockDir();
		seedHolder(file, { pid: process.ppid, host: "other-host" });
		expect(peekBotLock({ file, hostname: os.hostname() })?.host).toBe("other-host");
	});
});
