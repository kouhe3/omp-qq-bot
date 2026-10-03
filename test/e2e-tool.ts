/**
 * 第二阶段 e2e：`qq` 工具面 + peer 跨进程持久化。
 *
 * 自包含（自己的 QQBOT_STATE_DIR，不依赖其它阶段、不碰真实 agent 目录）：
 *   1. 进程 A：qrc 会话 + 一条 `/ping` 入站 → 登记 peer 并落盘（命令被拦截，不起模型轮次）；
 *   2. 进程 B：print 会话调 `qq status` / `qq list` → peer 从磁盘恢复出来。
 *
 * 运行：bun run test/e2e-tool.ts
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PEER_ID = "qq-c2c-a1b2c3d4e5f6a7b8";
const TARGET_ID = "A1B2C3D4E5F6A7B8";
const PROMPT = [
	"请按顺序调用 qq 工具三次，并把工具返回的原始文本原样作为最终回答输出：",
	'1. {"action":"status"}',
	'2. {"action":"list"}',
	`3. {"action":"log","peer":"${PEER_ID}"}`,
	"不要解释，不要改动文本。",
].join("\n");

const stamp = `${Date.now()}`;
const root = path.join(os.tmpdir(), `qqbot-e2e-tool-${stamp}`);
const cwd = path.join(root, "cwd");
mkdirSync(cwd, { recursive: true });
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
mkdirSync(path.join(mockDir, "inbox"), { recursive: true });
writeFileSync(
	path.join(mockDir, "inbox", "001.json"),
	JSON.stringify({ scope: "c2c", targetId: TARGET_ID, content: "/ping", messageId: "e2e-tool-1" }),
);

const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${description}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(description);
};

console.log(`e2e(tool) 目录：${root}`);
// ── 进程 A：让 peer 真的从「另一个进程」写进磁盘 ────────────────────────────
const peersFile = path.join(stateDir, "qqbot-peers.json");
const producer = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve", "--tools=read"], {
	cwd,
	// 隔离机器上真实的 <agentDir>/qqbot.json（指到不存在的路径＝全默认）。
	env: {
		...process.env,
		QQBOT_TRANSPORT: "mock",
		QQBOT_MOCK_DIR: mockDir,
		QQBOT_STATE_DIR: stateDir,
		QQBOT_CONFIG_PATH: path.join(root, "no-qqbot.json"),
	},
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
});
const peerDeadline = Date.now() + 60_000;
let peerWritten = false;
while (Date.now() < peerDeadline && !peerWritten) {
	await Bun.sleep(300);
	try {
		peerWritten = readFileSync(peersFile, "utf8").includes(PEER_ID);
	} catch {
		// 文件还没写出来
	}
}
await producer.stdin.end();
await Promise.race([producer.exited, Bun.sleep(5_000).then(() => producer.kill())]);
check(peerWritten, "进程 A 把 peer 写进 QQBOT_STATE_DIR", peersFile);

const startedAt = Date.now();
const proc = Bun.spawn(["omp", "-p", "--auto-approve", "--tools=qq"], {
	cwd,
	env: {
		...process.env,
		QQBOT_TRANSPORT: "mock",
		QQBOT_MOCK_DIR: mockDir,
		QQBOT_STATE_DIR: stateDir,
		QQBOT_CONFIG_PATH: path.join(root, "no-qqbot.json"),
	},
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
});
proc.stdin.write(PROMPT);
await proc.stdin.end();
const timeout = setTimeout(() => proc.kill(), 180_000);
const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
clearTimeout(timeout);
console.log(`--- omp exit=${exitCode} ---`);
console.log(stdout.trim().split("\n").slice(-12).join("\n"));

const transcript = findTranscript(path.join(os.homedir(), ".omp", "agent", "sessions"), startedAt, `qqbot-e2e-tool-${stamp}`);
check(transcript !== undefined, "找到本次运行的会话转录");
if (transcript) {
	const text = readFileSync(transcript, "utf8");
	check(text.includes("渠道：运行中（transport=mock）"), "qq status 报告渠道运行中");
	check(text.includes("已知 QQ 会话"), "qq list 返回了 peer 列表");
	check(text.includes(PEER_ID), `进程 A 写在磁盘上的 peer 被进程 B 恢复（${PEER_ID}）`);
	// qq log：模型侧的「看完整消息」入口（主会话卡片正文有 8000 字符上限）。
	check(text.includes("完整转录：") && text.includes("[qq] /ping"), "qq log 动作返回转录内容（含入站原文）");
}

console.log(failures.length === 0 ? "\nE2E(tool) PASS" : `\nE2E(tool) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);

/** 会话目录按 cwd slug 命名，slug 含本次运行的唯一 stamp，用它精确定位。 */
function findTranscript(dir: string, since: number, marker: string): string | undefined {
	let newest: { file: string; mtime: number } | undefined;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		if (!entry.includes(marker)) continue;
		const sessionDir = path.join(dir, entry);
		let files: string[];
		try {
			files = readdirSync(sessionDir);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const full = path.join(sessionDir, file);
			try {
				const info = statSync(full);
				if (info.mtimeMs < since) continue;
				if (!newest || info.mtimeMs > newest.mtime) newest = { file: full, mtime: info.mtimeMs };
			} catch {
				// 竞态：跳过
			}
		}
	}
	return newest?.file;
}
