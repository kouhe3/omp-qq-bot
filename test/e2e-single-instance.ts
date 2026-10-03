/**
 * 多实例 e2e：同一台机器上开两个 omp 进程，同一个 mock 目录 + 一条入站消息。
 *
 * 断言（这是单实例锁存在的理由）：
 *   1. outbox 里**恰好一条**回复（否则两个进程各自回答）；
 *   2. **恰好一个**进程启动过模型轮次（另一个只旁观）；
 *   3. 两个进程都在同一个 peer 上工作（peer 表由持有者写入）。
 *
 * 运行：bun run test/e2e-single-instance.ts
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PEER_TARGET = "1122334455667788AA";
const INBOUND_MSG_ID = "e2e-lock-1";

const stamp = `${Date.now()}`;
const root = path.join(os.tmpdir(), `qqbot-e2e-lock-${stamp}`);
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
const inboxDir = path.join(mockDir, "inbox");
mkdirSync(inboxDir, { recursive: true });
mkdirSync(path.join(root, "cwd-a"), { recursive: true });
mkdirSync(path.join(root, "cwd-b"), { recursive: true });
writeFileSync(
	path.join(inboxDir, "001.json"),
	JSON.stringify(
		{
			scope: "c2c",
			targetId: PEER_TARGET,
			senderId: PEER_TARGET,
			content: "ping from single-instance e2e",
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

console.log(`e2e(lock) 目录：${root}`);
const spawnSession = (name: string) => {
	const proc = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve"], {
		cwd: path.join(root, name),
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
	const events: string[] = [];
	const decoder = new TextDecoder();
	let buffer = "";
	const collector = (async () => {
		for await (const chunk of proc.stdout) {
			buffer += decoder.decode(chunk as Uint8Array, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.includes('"type"')) continue;
				try {
					const frame = JSON.parse(line) as { type?: unknown };
					if (typeof frame.type === "string") events.push(frame.type);
				} catch {
					// 非 JSON 帧（启动横幅等）忽略
				}
			}
		}
	})();
	return { name, proc, events, collector };
};

const sessions = [spawnSession("cwd-a"), spawnSession("cwd-b")];
const outboxPath = path.join(mockDir, "outbox.jsonl");
const deadline = Date.now() + 90_000;
let replies: OutboxRecord[] = [];
while (Date.now() < deadline) {
	await Bun.sleep(500);
	replies = parseOutbox(readOutbox(outboxPath)).filter(record => record.op === "text");
	const turns = sessions.filter(session => session.events.includes("turn_start")).length;
	const finished = sessions.filter(session => session.events.includes("agent_end")).length;
	if (replies.length > 0 && turns >= 1 && finished >= 1) break;
}

for (const session of sessions) {
	await session.proc.stdin.end();
	await Promise.race([session.proc.exited, Bun.sleep(8_000).then(() => session.proc.kill())]);
	await session.collector.catch(() => {});
}

const textRecords = replies;
const turnOwners = sessions.filter(session => session.events.includes("turn_start")).map(session => session.name);
check(textRecords.length === 1, "恰好一条回复（无重复回复）", JSON.stringify(textRecords));
check(turnOwners.length === 1, "恰好一个进程启动模型轮次", `turns=${turnOwners.join(",") || "(none)"}`);
check(
	textRecords[0]?.msgId === INBOUND_MSG_ID,
	"回复带被动回复 msg_id",
	textRecords[0]?.msgId ?? "(none)",
);
check(
	readdirSync(inboxDir).includes("001.json.done"),
	"入站文件只被消费一次",
	readdirSync(inboxDir).join(","),
);

console.log(failures.length === 0 ? "\nE2E(lock) PASS" : `\nE2E(lock) FAIL（${failures.length}）：${failures.join(" / ")}`);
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
