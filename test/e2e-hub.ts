/**
 * Agent Hub e2e：点 QQ peer 不能崩。
 *
 * 症状（用户报的）：在 Agent Hub 里点 peer →
 *   `undefined is not an object (evaluating 'this.ctx.viewSession.agent.getPendingToolResults')`
 * 根因：peer 的 session 是**替身**（只为 host 的 IrcBus 出站用），而 Hub 的聚焦路径
 * （`session-focus-controller#attach`）把 `registry.get(id).session` 当真实 AgentSession
 * 用：`target.subscribe()`、`statusLine.setSession()`、`agent.getPendingToolResults()`…
 *
 * 断言：
 *   1. 双击 ← 能打开 Hub，且列表里有 peer 行；
 *   2. 点它之后**不出现** JSC 崩溃文本；
 *   3. 页面回到主会话并给出可读说明（peer 是外部渠道端点，不是可查看的 omp 子会话）。
 *
 * 运行：bun run test/e2e-hub.ts
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

const PEER_ID = "qq-c2c-a1b2c3d4e5f6a7b8";
const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${description}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(description);
};

const root = mkdtempSync(path.join(os.tmpdir(), "qqbot-e2e-hub-"));
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
mkdirSync(path.join(mockDir, "inbox"), { recursive: true });
mkdirSync(stateDir, { recursive: true });
console.log(`e2e(hub) 目录：${root}`);

const pipe = `\\\\.\\pipe\\qqbot-e2e-hub-${Date.now()}`;
const proc = Bun.spawn(["omp"], {
	cwd: root,
	env: { ...process.env, OMP_TUI_DEBUG: pipe, QQBOT_TRANSPORT: "mock", QQBOT_MOCK_DIR: mockDir, QQBOT_STATE_DIR: stateDir },
	terminal: { cols: 130, rows: 45, data() {} },
});

async function connectPipe(): Promise<Socket> {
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
	throw new Error("OMP_TUI_DEBUG 管道连不上");
}

const socket = await connectPipe();
socket.setEncoding("utf8");
const waiting: Array<(value: { lines?: string[] }) => void> = [];
let buffer = "";
socket.on("data", (chunk: string) => {
	buffer += chunk;
	let index = buffer.indexOf("\n");
	while (index !== -1) {
		const line = buffer.slice(0, index).replace(/\r$/, "");
		buffer = buffer.slice(index + 1);
		if (line) waiting.shift()?.(JSON.parse(line) as { lines?: string[] });
		index = buffer.indexOf("\n");
	}
});
const req = (payload: Record<string, unknown>) =>
	new Promise<{ lines?: string[] }>(resolve => {
		waiting.push(resolve);
		socket.write(`${JSON.stringify(payload)}\n`);
	});
const frame = async (): Promise<string[]> => (await req({ op: "text" })).lines ?? [];
const keys = (value: string) => req({ op: "keys", keys: value });

await Bun.sleep(3_500);

// 一条 /ping：命令层就地回，不起模型轮次，只把 peer 登记进 registry（Hub 才有东西可点）。
writeFileSync(
	path.join(mockDir, "inbox", "001.json"),
	JSON.stringify({ scope: "c2c", targetId: "A1B2C3D4E5F6A7B8", content: "/ping", messageId: "hub-1" }),
);
await Bun.sleep(1_500);

// 双击 ← 打开 Agent Hub（第二次要落在 40–500ms 窗口里）。
await keys("left");
await Bun.sleep(120);
await keys("left");
await Bun.sleep(1_500);
let lines = await frame();
check(
	lines.some(line => /roster|agents|Agents/.test(line)),
	"双击 ← 打开了 Agent Hub",
	lines.filter(line => line.trim()).slice(-3).join(" | ").slice(0, 160),
);

const peerRow = lines.findIndex(line => line.includes(PEER_ID));
check(peerRow >= 0, "Hub 列表里有 QQ peer 行", `row=${peerRow}`);
if (peerRow >= 0) {
	// 先把光标移到 peer 行（j = 下移），再 enter 打开。
	for (let attempt = 0; attempt < 12; attempt++) {
		const current = await frame();
		const selected = current.findIndex(line => /[▸>›]/.test(line.slice(0, 3)) && line.includes(PEER_ID));
		if (selected >= 0) break;
		await keys("j");
		await Bun.sleep(300);
	}
	await keys("enter");
	await Bun.sleep(2_500);
	lines = await frame();
	const all = lines.join("\n");
	check(
		!all.includes("undefined is not an object"),
		"点 peer 不再触发 JSC 崩溃（undefined is not an object）",
		(all.match(/undefined is not an object[^\n]{0,80}/) ?? [""])[0],
	);
	check(
		all.includes("外部渠道端点"),
		"给出可读说明：peer 是外部渠道端点、不是可查看的 omp 子会话",
		lines.filter(line => line.includes("外部渠道端点")).join(" | ").slice(0, 200),
	);
}

await req({ op: "quit" });
await Bun.sleep(400);
proc.kill();

console.log(failures.length === 0 ? "\nE2E(hub) PASS" : `\nE2E(hub) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
