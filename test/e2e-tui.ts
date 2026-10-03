/**
 * 真实 TUI e2e：状态栏那一格 + 会话间交接 QQ 渠道。
 *
 * 为什么必须起真 TUI：`ctx.ui.setStatus` / `/qq connect|disconnect` 的价值全在
 * 「用户抬头就能看见、一句话就能换手」，只有真渲染 + 真输入才能证明。
 * 做法：以 PTY 起 omp，用 `OMP_TUI_DEBUG` 命名管道发 NDJSON 驱动输入、读绘制窗口。
 *
 * 断言链（两个会话 A/B）：
 *   1. A 启动即可用：`QQ ● 已连接（0 会话）`（状态目录用 QQBOT_STATE_DIR 隔离）；
 *   2. 一条入站后会话数实时 +1；
 *   3. B 不抢锁：显示 `QQ ○ 其它进程持有（pid A）`，`/qq connect` 被拒且状态不变；
 *   4. A `/qq disconnect` 后：A 自己变 `未连接（/qq connect）`，B 靠低频轮询自动跟上
 *      （持有者放锁这件事 B 不会收到通知）；
 *   5. B `/qq connect` 接手：状态变已连接，且从磁盘恢复出 A 写下的那批 peer。
 *
 * 运行：bun run test/e2e-tui.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${description}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(description);
};

const root = mkdtempSync(path.join(os.tmpdir(), "qqbot-e2e-tui-"));
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
const cwd = path.join(root, "cwd");
mkdirSync(path.join(mockDir, "inbox"), { recursive: true });
mkdirSync(stateDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
console.log(`e2e(tui) 目录：${root}`);

interface TuiSession {
	name: string;
	pid: number;
	dump(): Promise<string[]>;
	status(): Promise<string>;
	type(text: string): Promise<void>;
	stop(): Promise<void>;
}

async function connectPipe(pipe: string): Promise<Socket> {
	for (let attempt = 0; attempt < 60; attempt++) {
		const candidate = connect(pipe);
		const socket = await new Promise<Socket | undefined>(resolve => {
			candidate.once("connect", () => resolve(candidate));
			candidate.once("error", () => {
				candidate.destroy();
				resolve(undefined);
			});
		});
		if (socket) return socket;
		await Bun.sleep(500);
	}
	throw new Error(`OMP_TUI_DEBUG 管道连不上：${pipe}`);
}

async function startSession(name: string, options: { force?: boolean } = {}): Promise<TuiSession> {
	const pipe = `\\\\.\\pipe\\qqbot-e2e-tui-${name}-${Date.now()}`;
	const proc = Bun.spawn(["omp"], {
		cwd,
		env: {
			...process.env,
			OMP_TUI_DEBUG: pipe,
			QQBOT_TRANSPORT: "mock",
			QQBOT_MOCK_DIR: mockDir,
			QQBOT_STATE_DIR: stateDir,
			// 隔离机器上真实的 <agentDir>/qqbot.json（指到不存在的路径＝全默认）。
			QQBOT_CONFIG_PATH: path.join(root, "no-qqbot.json"),
			...(options.force ? { QQBOT_FORCE: "1" } : {}),
		},
		terminal: { cols: 130, rows: 45, data() {} },
	});
	const socket = await connectPipe(pipe);
	socket.setEncoding("utf8");
	interface DebugReply {
		lines?: string[];
		pid?: number;
	}
	const waiting: Array<(value: DebugReply) => void> = [];
	let buffer = "";
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index !== -1) {
			const line = buffer.slice(0, index).replace(/\r$/, "");
			buffer = buffer.slice(index + 1);
			if (line) {
				waiting.shift()?.(JSON.parse(line) as DebugReply);
			}
			index = buffer.indexOf("\n");
		}
	});
	const req = (payload: Record<string, unknown>) =>
		new Promise<DebugReply>(resolve => {
			waiting.push(resolve);
			socket.write(`${JSON.stringify(payload)}\n`);
		});
	const dump = async (): Promise<string[]> =>
		((await req({ op: "text" })).lines ?? []).map(line => line.replace(/\s+$/, ""));
	// `omp` 是 shim：Bun.spawn 拿到的 pid 不是 TUI 进程，锁里的 pid 得从 info 取。
	const info = await req({ op: "info" });
	/** 状态栏是底部那一行，且含 QQ 字样；从下往上找最稳。 */
	const status = async (): Promise<string> => {
		const lines = await dump();
		for (let index = lines.length - 1; index >= Math.max(0, lines.length - 4); index--) {
			const line = lines[index] ?? "";
			const at = line.indexOf("QQ ");
			if (at !== -1) return line.slice(at).trim();
		}
		return "";
	};
	return {
		name,
		pid: info.pid ?? proc.pid,
		dump,
		status,
		type: async text => {
			await req({ op: "paste", text });
			await req({ op: "keys", keys: "enter" });
		},
		stop: async () => {
			await req({ op: "quit" }).catch(() => ({}));
			await Promise.race([proc.exited, Bun.sleep(3_000).then(() => proc.kill())]);
		},
	};
}

/** 等到状态栏出现期望片段（状态是异步刷的：入站、轮询、命令都要时间）。 */
async function waitStatus(session: TuiSession, expect: string, ms: number): Promise<string> {
	const deadline = Date.now() + ms;
	let last = "";
	while (Date.now() < deadline) {
		last = await session.status();
		if (last.includes(expect)) return last;
		await Bun.sleep(400);
	}
	return last;
}

const a = await startSession("a", { force: true });
let status = await waitStatus(a, "已连接", 30_000);
check(status.includes("QQ ● 已连接（0 会话）"), "A 启动即接管：状态栏显示已连接且会话数为 0", status);

// 新 openid 的 /ping：命令层就地回，不起模型轮次，但会登记 peer。
writeFileSync(
	path.join(mockDir, "inbox", "001.json"),
	JSON.stringify({ scope: "c2c", targetId: "F0E1D2C3B4A59687", content: "/ping", messageId: "tui-1" }),
);
status = await waitStatus(a, "1 会话", 15_000);
check(status.includes("QQ ● 已连接（1 会话）"), "一条入站后状态栏会话数实时 +1", status);

const b = await startSession("b");
status = await waitStatus(b, "持有", 30_000);
check(status.includes(`QQ ○ 其它进程持有（pid ${a.pid}）`), "B 不抢锁：状态栏指向 A 的 pid", status);

await b.type("/qq connect");
await Bun.sleep(1_500);
status = await b.status();
check(status.includes("其它进程持有"), "B /qq connect 被拒（A 持有时不许重复连）", status);

await a.type("/qq disconnect");
status = await waitStatus(a, "未连接", 10_000);
check(status.includes("QQ ○ 未连接（/qq connect）"), "A 断开后自己变成未连接并提示接手方式", status);

// A 放锁不会有通知：B 得靠 10s 轮询自己发现，这正是「抬头看一眼就是真的」。
status = await waitStatus(b, "未连接", 20_000);
check(status.includes("QQ ○ 未连接（/qq connect）"), "B 轮询发现锁已空出（无需手动刷）", status);

await b.type("/qq connect");
status = await waitStatus(b, "已连接", 20_000);
check(status.includes("QQ ● 已连接（1 会话）"), "B 接手成功且恢复出 A 写下的 peer", status);

const peerFile = JSON.parse(readFileSync(path.join(stateDir, "qqbot-peers.json"), "utf8")) as {
	peers?: Array<{ id?: string }>;
};
check(
	(peerFile.peers ?? []).some(peer => peer.id === "qq-c2c-f0e1d2c3b4a59687"),
	"peer 表落在 QQBOT_STATE_DIR 下且含 A 期间登记的会话（不污染真实 agent 目录）",
	path.join(stateDir, "qqbot-peers.json"),
);

await a.stop();
await b.stop();

console.log(failures.length === 0 ? "\nE2E(tui) PASS" : `\nE2E(tui) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
