/**
 * 入站幂等 e2e：平台把同一条消息推两遍，模型只该被唤起一次、对方只该收到一条回复。
 *
 * QQ 不保证 at-most-once（重连重叠/断线补投），SDK 的 `messageFilter` 只有 5s/1000 条
 * 的窗口；这里直接把同一个 `messageId` 写成两份 inbox 文件，钉住渠道层的幂等表
 *（`src/inbound-dedupe.ts`）真的接在注入之前：重复的那份不进 `qq:incoming`、
 * 不触发第二轮，也不会让回复变成两条。
 *
 * 运行：bun run test/e2e-dedup.ts
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PEER_TARGET = "AABBCCDDEEFF0011";
const PEER_ID = `qq-c2c-${PEER_TARGET.toLowerCase()}`;
const INBOUND_MSG_ID = "e2e-dedup-1";

const stamp = `${Date.now()}`;
const root = path.join(os.tmpdir(), `qqbot-e2e-dedup-${stamp}`);
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
const cwd = path.join(root, "cwd");
const inboxDir = path.join(mockDir, "inbox");
mkdirSync(inboxDir, { recursive: true });
mkdirSync(cwd, { recursive: true });

const inbound = JSON.stringify(
	{
		scope: "c2c",
		targetId: PEER_TARGET,
		senderId: PEER_TARGET,
		content: "dedup e2e（请回一句 pong）",
		messageId: INBOUND_MSG_ID,
		timestamp: Date.now(),
	},
	null,
	"\t",
);
// 平台重推：两个文件、同一份消息身份。mock 传输层会依次投递两次。
writeFileSync(path.join(inboxDir, "001.json"), inbound, "utf8");
writeFileSync(path.join(inboxDir, "002.json"), inbound, "utf8");

const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${description}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(description);
};

console.log(`e2e(dedup) 目录：${root}`);
const startedAt = Date.now();
// 兜底设成最敏感的 relay：若重复入站进了上下文，就会多出一条回复（或第二条被丢后仍多发一次）。
const proc = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve", "--tools=read"], {
	cwd,
	env: {
		...process.env,
		QQBOT_TRANSPORT: "mock",
		QQBOT_MOCK_DIR: mockDir,
		QQBOT_STATE_DIR: stateDir,
		QQBOT_CONFIG_PATH: path.join(root, "no-qqbot.json"),
		QQBOT_REPLY_FALLBACK: "relay",
	},
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
});

const eventTypes: string[] = [];
const decoder = new TextDecoder();
let buffer = "";
const outboxPath = path.join(mockDir, "outbox.jsonl");
let sawAgentEnd = false;
let agentEnds = 0;
const deadline = Date.now() + 150_000;
const killer = setTimeout(() => {
	console.log("超时：杀掉 omp");
	proc.kill();
}, 150_000);
outer: for await (const chunk of proc.stdout) {
	buffer += decoder.decode(chunk as Uint8Array, { stream: true });
	const lines = buffer.split("\n");
	buffer = lines.pop() ?? "";
	for (const line of lines) {
		if (!line.includes('"type"')) continue;
		try {
			const frame = JSON.parse(line) as { type?: unknown };
			if (typeof frame.type === "string") eventTypes.push(frame.type);
			if (frame.type === "agent_end") {
				sawAgentEnd = true;
				agentEnds += 1;
			}
		} catch {
			// 非 JSON 帧忽略
		}
	}
	if (sawAgentEnd && Date.now() > deadline - 145_000) break outer;
	if (Date.now() > deadline) break;
}
clearTimeout(killer);
check(sawAgentEnd, "模型轮次结束（RPC agent_end）", eventTypes.slice(-5).join(","));

let replies: OutboxRecord[] = [];
const replyDeadline = Date.now() + 20_000;
while (Date.now() < replyDeadline) {
	replies = parseOutbox(readOutbox(outboxPath)).filter(record => record.op === "text");
	if (replies.length > 0) break;
	await Bun.sleep(300);
}
if (replies.length > 0) await Bun.sleep(2_000);
replies = parseOutbox(readOutbox(outboxPath)).filter(record => record.op === "text");

await proc.stdin.end();
await Promise.race([proc.exited, Bun.sleep(10_000).then(() => proc.kill())]);
await new Response(proc.stderr).text().catch(() => "");

check(replies.length === 1, "对方恰好收到一条回复（重复入站没有换来第二条）", JSON.stringify(replies));
check(replies[0]?.msgId === INBOUND_MSG_ID, "回复带被动回复 msg_id", replies[0]?.msgId ?? "");
check(agentEnds === 1, "只起了一轮（重复入站没有把模型唤起两次）", `agent_end × ${agentEnds}`);

const finished = readdirSync(inboxDir).filter(name => name.endsWith(".done")).length;
check(finished === 2, "两份 inbox 都被处理掉（第二份是被幂等表丢掉，不是没读到）", `${finished}/2`);

const transcript = findTranscript(path.join(os.homedir(), ".omp", "agent", "sessions"), startedAt, `qqbot-e2e-dedup-${stamp}`);
check(transcript !== undefined, "找到本次运行的会话转录");
if (transcript) {
	const text = readFileSync(transcript, "utf8");
	const cards = text.split("qq:incoming").length - 1;
	check(cards === 1, "会话里只有一条 qq:incoming（重复那份没有进上下文）", `× ${cards}`);
	check(text.includes(PEER_ID), `转录里有 peer id ${PEER_ID}`);
}

console.log(failures.length === 0 ? "\nE2E(dedup) PASS" : `\nE2E(dedup) FAIL（${failures.length}）：${failures.join(" / ")}`);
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

/** 会话目录按 cwd slug 命名，slug 含本次运行的唯一 stamp。 */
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