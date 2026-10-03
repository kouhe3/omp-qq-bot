/**
 * 端到端验证（不需要 QQ 凭据）：
 *   文件投递 QQ 消息 → mock 传输层 → peer 注册 → 主会话 irc:incoming 卡片 →
 *   模型 `write agent://qq-c2c-…` → mock 出站记录。
 *
 * 为什么用 RPC 模式而不是 `omp -p`：`-p` 的初始 prompt 会和「QQ 消息唤起的那一轮」
 * 抢同一轮（AgentBusyError），而空 stdin 会让进程在唤醒轮跑完前退出。RPC 模式
 * 让唯一的一轮就是 QQ 唤醒轮，我们用 stdout 的 `agent_end` 事件同步。
 *
 * 运行：bun run test/e2e-mock.ts（需要本机已装 omp 且扩展已加载）
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PEER_TARGET = "A1B2C3D4E5F6A7B8";
/** 与 src/peer-id.ts 的 sanitizeIdPart 一致：小写、非法字符换 -。 */
const PEER_ID = `qq-c2c-${PEER_TARGET.toLowerCase()}`;
/** 入站正文；模型回复措辞自由，断言只要求回到同一个 peer 且提到 pong。 */
const INBOUND_TEXT = "ping from mock QQ";
const INBOUND_MSG_ID = "e2e-inbound-1";
const TURN_TIMEOUT_MS = 180_000;

const stamp = `${Date.now()}`;
const root = path.join(os.tmpdir(), `qqbot-e2e-${stamp}`);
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
			senderName: "e2e",
			content: INBOUND_TEXT,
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

console.log(`e2e 目录：${root}`);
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

// 等 QQ 唤醒轮结束（agent_end）或超时；stdin 保持打开，让 RPC 会话活着。
const decoder = new TextDecoder();
const eventTypes: string[] = [];
let sawAgentEnd = false;
let buffer = "";
const deadline = Date.now() + TURN_TIMEOUT_MS;
// 模型/网关卡住时不能把整个测试套挂死：到点杀进程，让断言以失败收场。
const killer = setTimeout(() => {
	console.log(`超时 ${TURN_TIMEOUT_MS}ms：杀掉 omp`);
	proc.kill();
}, TURN_TIMEOUT_MS);
outer: for await (const chunk of proc.stdout) {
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
		if (!frame || typeof frame !== "object" || !("type" in frame) || typeof frame.type !== "string") continue;
		eventTypes.push(frame.type);
		if (frame.type === "agent_end") {
			sawAgentEnd = true;
			break outer;
		}
	}
	if (Date.now() > deadline) {
		console.log("等待 agent_end 超时");
		break;
	}
}
clearTimeout(killer);
check(sawAgentEnd, "QQ 消息唤起了模型轮次并结束（RPC agent_end）", eventTypes.slice(-8).join(","));
check(eventTypes.includes("turn_start"), "QQ 消息驱动了一轮（RPC turn_start）", eventTypes.slice(0, 8).join(","));

// 结束 RPC 会话：stdin 关闭后进程排空并退出。
await proc.stdin.end();
const exitCode = await Promise.race([
	proc.exited,
	new Promise<number>(resolve =>
		setTimeout(() => {
			proc.kill();
			resolve(-1);
		}, 15_000),
	),
]);
console.log(`--- omp exit=${exitCode} ---`);
const stderr = await new Response(proc.stderr).text();
if (stderr.trim()) console.log(`--- stderr ---\n${stderr.trim().split("\n").slice(-10).join("\n")}`);

// 1) 入站文件被消费
const leftovers = readdirSync(inboxDir);
check(leftovers.includes("001.json.done"), "mock 入站文件被消费", leftovers.join(","));

// 2) 出站记录：模型是否用 IRC peer 路径回复
let outbox = "";
try {
	outbox = readFileSync(path.join(mockDir, "outbox.jsonl"), "utf8");
} catch {
	outbox = "";
}
const outRecords = parseOutbox(outbox);
const replies = outRecords.filter(record => record.op === "text" && record.targetId === PEER_TARGET);
check(outRecords.some(record => record.op === "typing"), "私聊收到输入态（typing）");
check(replies.length > 0, "模型通过 write agent://<peer> 出了站", JSON.stringify(outRecords));
check(
	replies.some(record => /pong/i.test(record.text ?? "")),
	"出站正文回应了 ping（含 pong）",
	JSON.stringify(replies),
);
check(
	replies.length > 0 && replies.every(record => record.msgId === INBOUND_MSG_ID),
	"出站带被动回复 msg_id（QQ 回复窗口凭据）",
	JSON.stringify(replies.map(record => record.msgId)),
);

// 3) 会话转录：irc:incoming 卡片 + peer id
const transcript = findTranscript(path.join(os.homedir(), ".omp", "agent", "sessions"), startedAt, `qqbot-e2e-${stamp}`);
check(transcript !== undefined, "找到本次运行的会话转录");
if (transcript) {
	console.log(`转录：${transcript}`);
	const text = readFileSync(transcript, "utf8");
	check(text.includes("irc:incoming"), "转录里有 irc:incoming 卡片");
	check(text.includes(PEER_ID), `转录里有 peer id ${PEER_ID}`);
	check(text.includes(INBOUND_TEXT), "转录里有原始 QQ 正文");
	check(text.includes(`agent://${PEER_ID}`), "转录里有 write agent://<peer> 调用");
}

console.log(failures.length === 0 ? "\nE2E PASS" : `\nE2E FAIL（${failures.length}）：${failures.join(" / ")}`);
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

interface OutboxRecord {
	op: string;
	targetId?: string;
	text?: string;
	msgId?: string;
}

/** outbox.jsonl 是 mock 传输层写的出站流水，这里逐行做运行时收窄。 */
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
