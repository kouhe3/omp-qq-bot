/**
 * sdk 传输层 e2e：**启动失败必须是有界的，不能变成宿主 30s handler 超时**。
 *
 * 线上症状（用户报的）：`Extension "…/tencent_qq_bot/index.ts" error: handler timed out after 30000ms`。
 * 根因：SDK 的 `QQBot.start()` 契约是「在 stop 或被 abort 之前一直挂着」，一旦 token 拿到、
 * 网关开始连接，`await bot.start()` 就永远不返回 → session_start handler 被宿主在 30s 砍掉。
 *
 * 本 e2e 用假凭据跑真实 sdk 路径（token 拿不到 → 启动期就报错），断言：
 *   1. 40s 内**没有** `handler timed out` / `extension_error` 帧；
 *   2. 失败原因写进日志（可操作信息，而不是静默）；
 *   3. 失败后**放掉单实例锁**（不占着位置）。
 *
 * 运行：bun run test/e2e-sdk-guard.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const APP_ID = `fake-app-id-e2e-${Date.now()}`;
const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${description}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(description);
};

const root = mkdtempSync(path.join(os.tmpdir(), "qqbot-e2e-sdk-"));
const cwd = path.join(root, "cwd");
const stateDir = path.join(root, "state");
/** 机器上真实的 `<agentDir>/qqbot.json` 会带着真凭据漏进来（场景二要断言「完全没配」），
 *  用 `QQBOT_CONFIG_PATH` 指到一个不存在的文件＝全默认。 */
const noConfig = path.join(root, "no-such-qqbot.json");
mkdirSync(cwd, { recursive: true });
console.log(`e2e(sdk) 目录：${root}`);

const startedAt = Date.now();
const proc = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve"], {
	cwd,
	env: {
		...process.env,
		QQBOT_TRANSPORT: "websocket",
		QQBOT_APP_ID: APP_ID,
		QQBOT_APP_SECRET: "fake-secret-e2e",
		QQBOT_STATE_DIR: stateDir,
		QQBOT_CONFIG_PATH: noConfig,
	},
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
});

const frames: string[] = [];
const collector = (async () => {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of proc.stdout) {
		buffer += decoder.decode(chunk as Uint8Array, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (line.includes('"type"')) frames.push(line);
		}
	}
})();

// 40s：超过宿主 30s handler 超时，足够暴露「超时被砍」的旧行为。
const deadline = Date.now() + 40_000;
let timedOut = false;
while (Date.now() < deadline) {
	await Bun.sleep(1_000);
	if (frames.some(frame => frame.includes("timed out"))) {
		timedOut = true;
		break;
	}
}
const alive = proc.exitCode === null;
await proc.stdin.end();
await Promise.race([proc.exited, Bun.sleep(5_000).then(() => proc.kill())]);
await collector.catch(() => {});

check(!timedOut, "没有出现 handler timed out（启动失败是有界的）", frames.find(f => f.includes("timed out")) ?? "");

const errorFrames = frames.filter(frame => frame.includes('"type":"extension_error"'));
check(errorFrames.length === 0, "没有 extension_error 帧（30s 超时就会产生它）", errorFrames.slice(0, 2).join(" | "));

// 状态栏走过的状态序列（RPC 模式下 setStatus 会以 extension_ui_request 帧出来）。
const statusTexts = frames
	.filter(frame => frame.includes('"method":"setStatus"') && frame.includes('"statusKey":"qq"'))
	.map(frame => (JSON.parse(frame) as { statusText?: string }).statusText ?? "");
check(statusTexts.length > 0, "状态栏收到了状态更新", statusTexts.join(" → "));
check(
	statusTexts.at(-1)?.includes("连接失败") === true,
	"最终停在「连接失败」，不是留在「连接中」（状态要收敛到真话）",
	statusTexts.at(-1) ?? "",
);
check(alive, "启动失败不影响会话本身（进程照常活着）");

// 日志里要留下可操作的失败原因（appId 是本轮唯一值，不会命中别的进程）。
const logDir = path.join(os.homedir(), ".omp", "logs");
let runLog: string | undefined;
try {
	for (const entry of readdirSync(logDir)) {
		if (!entry.endsWith(".log")) continue;
		const full = path.join(logDir, entry);
		try {
			if (statSync(full).mtimeMs < startedAt - 5_000) continue;
			const text = readFileSync(full, "utf8");
			if (text.includes(APP_ID)) runLog = text;
		} catch {
			// 竞态：跳过
		}
	}
} catch {
	// 没有日志目录
}
check(runLog !== undefined, "找到本轮的扩展日志");
if (runLog !== undefined) {
	check(runLog.includes("启动失败"), "启动失败原因写进了日志", (runLog.match(/QQ Bot: .*/g) ?? []).slice(-2).join(" | "));
}
check(!existsSync(path.join(stateDir, "qqbot.lock")), "启动失败后放掉单实例锁（不占位置）");

// ── 场景二：完全没配凭据的会话**不碰状态目录**（不占锁、不写 peer 表）──────────────
// 否则光是开个 omp 会话就会在真实 agentDir 里留下锁与 peer 文件（踩过）。
const bareState = path.join(root, "state-bare");
const bareCwd = path.join(root, "cwd-bare");
mkdirSync(bareCwd, { recursive: true });
const bare = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve"], {
	cwd: bareCwd,
	env: {
		...process.env,
		QQBOT_STATE_DIR: bareState,
		QQBOT_CONFIG_PATH: noConfig,
		QQBOT_TRANSPORT: undefined,
		QQBOT_APP_ID: undefined,
		QQBOT_APP_SECRET: undefined,
	} as Record<string, string | undefined>,
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
});
await Bun.sleep(12_000);
const bareAlive = bare.exitCode === null;
await bare.stdin.end();
await Promise.race([bare.exited, Bun.sleep(5_000).then(() => bare.kill())]);

check(bareAlive, "未配凭据的会话照常启动（扩展不拦路）");
check(!existsSync(path.join(bareState, "qqbot.lock")), "未配凭据：不抢单实例锁");
check(!existsSync(path.join(bareState, "qqbot-peers.json")), "未配凭据：不写 peer 表");

console.log(failures.length === 0 ? "\nE2E(sdk) PASS" : `\nE2E(sdk) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
