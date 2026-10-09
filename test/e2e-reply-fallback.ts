/**
 * 回复路径 e2e：一轮结束后对方**恰好**收到一条回复。
 *
 * 两条路必须互斥：
 *   a) 模型显式调 `qq` 工具 send → 出站清掉「待回复」标记 → 兜底不动；
 *   b) 模型只在正文里说话 → `agent_end` 时 `replyFallback=relay` 把那一段发出去。
 * 这里把兜底设成 `relay`（最敏感的一档）：守门标记若没被出站清掉，对方就会收到
 * **两条**——所以「恰好一条」这个断言同时钉住了 a 的清理与 b 的接线，且不依赖
 * 模型"愿不愿意调工具"（两种行为都算通过，只要不重复、不落空）。
 *
 * 运行：bun run test/e2e-reply-fallback.ts
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PEER_TARGET = "AABBCCDDEEFF0011";
const PEER_ID = `qq-c2c-${PEER_TARGET.toLowerCase()}`;
const INBOUND_MSG_ID = "e2e-fallback-1";

const stamp = `${Date.now()}`;
const root = path.join(os.tmpdir(), `qqbot-e2e-fallback-${stamp}`);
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
			content: "ping from reply-path e2e（请回一句 pong）",
			messageId: INBOUND_MSG_ID,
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

console.log(`e2e(fallback) 目录：${root}`);
const startedAt = Date.now();
// 注意：`--tools=read` / `--no-tools` 只收窄 **内建**工具，扩展注册的工具（如 `qq`）
// 照旧可调用（`resolveBuiltinToolPlan` 只处理内建名单）——所以「去掉发送工具」这条路
// 对渠道扩展走不通，本段改为断言两条回复路径互斥（见文件头）。
const proc = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve", "--tools=read"], {
	cwd,
	env: {
		...process.env,
		QQBOT_TRANSPORT: "mock",
		QQBOT_MOCK_DIR: mockDir,
		QQBOT_STATE_DIR: stateDir,
		// 隔离机器上真实的 <agentDir>/qqbot.json（指到不存在的路径＝全默认）。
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
const deadline = Date.now() + 150_000;
// 模型卡住时不能把测试套挂死：到点杀进程，断言以失败收场。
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
			if (frame.type === "agent_end") sawAgentEnd = true;
		} catch {
			// 非 JSON 帧忽略
		}
	}
	// agent_end 之后兜底还会跑一下，多等一会儿让 outbox 落地。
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
// 第一条落地后再静置一会儿：断言是「恰好一条」，重复发送可能晚几百毫秒才到。
if (replies.length > 0) await Bun.sleep(2_000);
replies = parseOutbox(readOutbox(outboxPath)).filter(record => record.op === "text");

await proc.stdin.end();
await Promise.race([proc.exited, Bun.sleep(10_000).then(() => proc.kill())]);
await new Response(proc.stderr).text().catch(() => "");

check(replies.length === 1, "对方恰好收到一条回复（工具发与兜底发不重复、也不落空）", JSON.stringify(replies));
check((replies[0]?.text ?? "").trim().length > 0, "回复正文非空", replies[0]?.text ?? "");
check(replies[0]?.msgId === INBOUND_MSG_ID, "回复带被动回复 msg_id", replies[0]?.msgId ?? "");

const transcript = findTranscript(path.join(os.homedir(), ".omp", "agent", "sessions"), startedAt, `qqbot-e2e-fallback-${stamp}`);
check(transcript !== undefined, "找到本次运行的会话转录");
if (transcript) {
	const text = readFileSync(transcript, "utf8");
	// 哪条路生效只作诊断用（两种都算通过，见文件头）。
	const viaTool = text.includes('"name":"qq"');
	console.log(`本轮回复路径：${viaTool ? "qq 工具 send" : "兜底 relay"}`);
	check(text.includes("qq:incoming"), "本轮是 QQ 入站唤起的（转录里有 qq:incoming）");
	const snippet = (replies[0]?.text ?? "").trim().slice(0, 12);
	check(snippet.length > 0 && text.includes(snippet), "出站正文来自模型这一轮的输出", snippet);
	check(text.includes(PEER_ID), `转录里有 peer id ${PEER_ID}`);
}

console.log(failures.length === 0 ? "\nE2E(fallback) PASS" : `\nE2E(fallback) FAIL（${failures.length}）：${failures.join(" / ")}`);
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
