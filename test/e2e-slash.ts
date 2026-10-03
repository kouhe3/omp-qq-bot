/**
 * 斜杠命令 e2e：QQ 用户发 `/help` → 扩展就地回复，**不打扰模型**。
 *
 * 断言：
 *   1. outbox 里有回给该 peer 的文本，且带上被动回复 msg_id；
 *   2. RPC 事件流里没有 turn_start/agent_end（命令被拦截，没进模型）；
 *   3. 会话转录里没有 irc:incoming（消息没有注入上下文）。
 *
 * 运行：bun run test/e2e-slash.ts
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PEER_TARGET = "F1E2D3C4B5A69788";
const PEER_ID = `qq-c2c-${PEER_TARGET.toLowerCase()}`;
const COMMAND_MSG_ID = "e2e-slash-1";

const stamp = `${Date.now()}`;
const root = path.join(os.tmpdir(), `qqbot-e2e-slash-${stamp}`);
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
const cwd = path.join(root, "cwd");
const inboxDir = path.join(mockDir, "inbox");
mkdirSync(inboxDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
writeFileSync(
	path.join(inboxDir, "001.json"),
	JSON.stringify(
		{
			scope: "c2c",
			targetId: PEER_TARGET,
			senderId: PEER_TARGET,
			content: "/help",
			messageId: COMMAND_MSG_ID,
			timestamp: Date.now(),
		},
		null,
		"\t",
	),
	"utf8",
);

const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${description}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(description);
};

console.log(`e2e(slash) 目录：${root}`);
const startedAt = Date.now();
const proc = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve"], {
	cwd,
	env: {
		...process.env,
		QQBOT_TRANSPORT: "mock",
		QQBOT_MOCK_DIR: mockDir,
		QQBOT_STATE_DIR: stateDir,
		// 隔离机器上真实的 <agentDir>/qqbot.json（指到不存在的路径＝全默认）。
		QQBOT_CONFIG_PATH: path.join(root, "no-qqbot.json"),
		QQBOT_MARKDOWN: "0",
	},
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
});

// 收事件流（只观察，不等待某个事件）；给命令处理留出时间后收工。
const eventTypes: string[] = [];
const decoder = new TextDecoder();
let buffer = "";
const collector = (async () => {
	for await (const chunk of proc.stdout) {
		buffer += decoder.decode(chunk as Uint8Array, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			let frame: unknown;
			try {
				frame = JSON.parse(line);
			} catch {
				continue;
			}
			if (frame && typeof frame === "object" && "type" in frame && typeof frame.type === "string") eventTypes.push(frame.type);
		}
	}
})();

const outboxPath = path.join(mockDir, "outbox.jsonl");
let reply: OutboxRecord | undefined;
const waitUntil = Date.now() + 20_000;
while (Date.now() < waitUntil && !reply) {
	await Bun.sleep(250);
	reply = parseOutbox(readOutbox(outboxPath)).find(record => record.op === "text" && record.targetId === PEER_TARGET);
}

await proc.stdin.end();
await Promise.race([proc.exited, Bun.sleep(10_000).then(() => proc.kill())]);
await collector.catch(() => {});
await Bun.sleep(200);

check(reply !== undefined, "/help 得到就地回复", JSON.stringify(parseOutbox(readOutbox(outboxPath))));
check((reply?.text ?? "").includes("可用命令"), "回复内容是命令帮助", reply?.text ?? "");
check(reply?.msgId === COMMAND_MSG_ID, "回复带被动回复 msg_id", reply?.msgId ?? "");
check(!eventTypes.includes("turn_start"), "没有启动模型轮次（命令被拦截）", eventTypes.slice(-6).join(","));

const transcript = findTranscript(path.join(os.homedir(), ".omp", "agent", "sessions"), startedAt, `qqbot-e2e-slash-${stamp}`);
if (transcript) {
	const text = readFileSync(transcript, "utf8");
	check(!text.includes("irc:incoming"), "命令没有注入上下文（无 irc:incoming 卡片）");
} else {
	// 本轮没有任何模型轮次，RPC 会话不落盘——这本身就是「命令没进模型」的证据。
	check(true, "没有会话转录（本轮没有模型轮次）");
}

// 命令也应当把会话登记成 peer，后续才能 write agent://<peer>。
const peersFile = path.join(stateDir, "qqbot-peers.json");
const peersRaw = readOutbox(peersFile);
check(peersRaw.includes(PEER_ID), `peer 已登记并落盘（${PEER_ID}）`, peersRaw.replace(/\s+/g, " "));

console.log(failures.length === 0 ? "\nE2E(slash) PASS" : `\nE2E(slash) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);

function readOutbox(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

interface OutboxRecord {
	op: string;
	targetId?: string;
	text?: string;
	msgId?: string;
}

/** outbox.jsonl 是 mock 传输层写的出站流水，逐行做运行时收窄。 */
function parseOutbox(raw: string): OutboxRecord[] {
	const out: OutboxRecord[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			continue;
		}
		if (!value || typeof value !== "object" || !("op" in value) || typeof value.op !== "string") continue;
		const record: OutboxRecord = { op: value.op };
		if ("targetId" in value && typeof value.targetId === "string") record.targetId = value.targetId;
		if ("text" in value && typeof value.text === "string") record.text = value.text;
		if ("msgId" in value && typeof value.msgId === "string") record.msgId = value.msgId;
		out.push(record);
	}
	return out;
}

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
