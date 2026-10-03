/**
 * e2e：`/qq send <peer> <正文>` —— 宿主/运维的显式发送入口。
 *
 * 这是 daemon（或任何 RPC 宿主）的「零模型轮次控制面」：`prompt("/qq send <peer> 正文")` 就够，
 * 不需要模型参与，也不占用被动回复预算之外的东西。
 *
 * 断言链：
 *   1. 入站消息造出 peer（mock 传输，不需要 QQ 凭据）；
 *   2. RPC `prompt` 把 `/qq send` 派发到扩展命令；
 *   3. mock outbox 收到该正文，且该正文也进了 peer 转录（Hub 视图靠它看到往返）；
 *   4. 该 prompt **没有**起模型轮次（`prompt_result.agentInvoked === false`，且 5s 内无 `agent_start`）；
 *   5. 多行正文原样：换行、连续空格、行首缩进不被切词吃掉；
 *   6. 缺正文 / 找不到 peer 时给出可读回绝，且不发任何东西；
 *   7. 含空格的别名能设（`/qq alias`）也能用（`/qq send`），正文不被引用吃掉。
 *
 * 运行：bun run test/e2e-send.ts
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** 只取我们关心的字段；其余原样留着方便失败时打印。 */
interface Frame {
	type?: string;
	id?: string;
	command?: string;
	success?: boolean;
	[key: string]: unknown;
}

const BODY = "你好，这是 daemon 发来的";
/** 多行正文：正文里的空白必须原样落盘，不能被 `split(/\s+/)` 压平。 */
const MULTILINE = "第一行\n第二行  连续空格\n    第三行缩进";
const TARGET_ID = "A1B2C3D4E5F6A7B8";
const INBOUND_ID = "e2e-send-1";
const stamp = `${Date.now()}`;
const root = path.join(os.tmpdir(), `qqbot-e2e-send-${stamp}`);
const cwd = path.join(root, "cwd");
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
const peersFile = path.join(stateDir, "qqbot-peers.json");
const outboxPath = path.join(mockDir, "outbox.jsonl");

mkdirSync(cwd, { recursive: true });
mkdirSync(path.join(mockDir, "inbox"), { recursive: true });
// `/ping` 是 QQ 侧客户端命令：不进模型，但入站会造出 peer —— 正是我们要的对象。
writeFileSync(
	path.join(mockDir, "inbox", "001.json"),
	JSON.stringify({ scope: "c2c", targetId: TARGET_ID, content: "/ping", messageId: INBOUND_ID }),
);

const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	if (ok) {
		console.log(`  ok   ${description}`);
		return;
	}
	failures.push(description);
	console.log(`  FAIL ${description}${detail ? ` — ${detail}` : ""}`);
};

console.log(`e2e(send) 目录：${root}`);

const proc = Bun.spawn(["omp", "--mode", "rpc", "--auto-approve", "--tools=read"], {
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

// ── 帧泵：把 stdout 行解析成帧，并支持「等某个帧出现」 ────────────────────────
const decoder = new TextDecoder();
const frames: Frame[] = [];
const waiters: { pred: (frame: Frame) => boolean; resolve: (frame: Frame) => void }[] = [];
let buffer = "";

async function pump(): Promise<void> {
	const stream = proc.stdout as ReadableStream<Uint8Array>;
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			index = buffer.indexOf("\n");
			if (!line.trim()) continue;
			let frame: Frame;
			try {
				frame = JSON.parse(line) as Frame;
			} catch {
				continue;
			}
			frames.push(frame);
			for (const waiter of [...waiters]) {
				if (!waiter.pred(frame)) continue;
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(frame);
			}
		}
	}
}
void pump();

function nextFrame(pred: (frame: Frame) => boolean, label: string, timeoutMs = 30_000): Promise<Frame> {
	const seen = frames.find(pred);
	if (seen) return Promise.resolve(seen);
	const { promise, resolve, reject } = Promise.withResolvers<Frame>();
	const waiter = { pred, resolve };
	waiters.push(waiter);
	setTimeout(() => {
		const index = waiters.indexOf(waiter);
		if (index >= 0) waiters.splice(index, 1);
		reject(new Error(`等待 ${label} 超时（${timeoutMs}ms）`));
	}, timeoutMs);
	return promise;
}

function send(frame: Record<string, unknown>): void {
	proc.stdin.write(`${JSON.stringify(frame)}\n`);
}

/** 从落盘 JSON 里取出 peer 数组；形状不认识就返回空数组。 */
function peerListOf(value: unknown): unknown[] {
	if (typeof value !== "object" || value === null || !("peers" in value)) return [];
	const peers = value.peers;
	return Array.isArray(peers) ? peers : [];
}

async function readOutbox(): Promise<{ text?: string; msgId?: string }[]> {
	try {
		return readFileSync(outboxPath, "utf8")
			.split("\n")
			.filter(line => line.trim().length > 0)
			.map(line => JSON.parse(line) as { text?: string; msgId?: string });
	} catch {
		return [];
	}
}

/** 等一条正文里带某段文字的 notify（命令 handler 的可见回执都走这里）。 */
function nextNotify(fragment: string, label: string, timeoutMs = 15_000): Promise<Frame> {
	return nextFrame(frame => frame.method === "notify" && JSON.stringify(frame).includes(fragment), label, timeoutMs);
}

/** 转录里那条 `assistant` 正文；`wanted` 用来认「正是这一条」。 */
function readAssistantText(file: string, wanted: string): string | undefined {
	try {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const entry = JSON.parse(line) as {
				type?: string;
				message?: { role?: string; content?: { text?: string }[] };
			};
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			const text = entry.message.content?.[0]?.text;
			if (text === wanted) return text;
		}
	} catch {
		// 还没写出来
	}
	return undefined;
}

try {
	await nextFrame(frame => frame.type === "ready", "ready 帧", 90_000);
	check(true, "宿主进入 RPC 循环");
} catch (error) {
	check(false, "宿主进入 RPC 循环", error instanceof Error ? error.message : String(error));
}

// ── 等 peer 落盘（入站 → peer 目录） ────────────────────────────────────────
let peerId = "";
const peerDeadline = Date.now() + 60_000;
while (Date.now() < peerDeadline && !peerId) {
	try {
		const parsed: unknown = JSON.parse(readFileSync(peersFile, "utf8"));
		// 落盘形状是 `{ version, peers: [...] }`；也容忍裸数组，方便跨版本复用。
		const list = Array.isArray(parsed) ? parsed : peerListOf(parsed);
		const first: unknown = list[0];
		if (typeof first === "object" && first !== null && "id" in first && typeof first.id === "string") {
			peerId = first.id;
		}
	} catch {
		// 还没写出来
	}
	if (!peerId) await Bun.sleep(250);
}
check(peerId.length > 0, "入站造出了 peer", peersFile);
if (!peerId) {
	// 诊断入口：把渠道自己的状态打出来，免得下次还要去翻 state 目录。
	send({ id: "diag-status", type: "prompt", message: "/qq status" });
	await Bun.sleep(2_000);
	const status = frames.find(frame => frame.method === "notify" && JSON.stringify(frame).includes("渠道"));
	console.log(`  …    /qq status：${status ? JSON.stringify(status).slice(0, 300) : "(没有输出)"}`);
}

// ① 正常发送：正文进 outbox，且没有模型轮次
if (peerId) {
	send({ id: "send-ok", type: "prompt", message: `/qq send ${peerId} ${BODY}` });
	try {
		const response = await nextFrame(frame => frame.id === "send-ok" && frame.type === "response", "send-ok 回包");
		check(response.success === true, "扩展命令被接受", JSON.stringify(response).slice(0, 200));
		// 扩展命令的完成信号是紧随其后的 `prompt_result`（response 里不带 data）。
		const result = await nextFrame(frame => frame.id === "send-ok" && frame.type === "prompt_result", "send-ok 完成");
		check(
			result.agentInvoked === false,
			"没有起模型轮次（prompt_result.agentInvoked=false）",
			JSON.stringify(result).slice(0, 200),
		);
	} catch (error) {
		check(false, "send-ok 回包（response + prompt_result）", error instanceof Error ? error.message : String(error));
	}

	try {
		await nextNotify("已发送到", "发送回执");
		check(true, "命令 handler 回了「已发送到」回执");
	} catch (error) {
		check(false, "命令 handler 回了「已发送到」回执", error instanceof Error ? error.message : String(error));
	}

	let sent: { text?: string; msgId?: string } | undefined;
	const outboxDeadline = Date.now() + 15_000;
	while (Date.now() < outboxDeadline && !sent) {
		sent = (await readOutbox()).find(record => record.text === BODY);
		if (!sent) await Bun.sleep(200);
	}
	check(sent !== undefined, "outbox 收到了这条正文", JSON.stringify(await readOutbox()).slice(0, 200));
	check(sent?.msgId === INBOUND_ID, "走的是被动回复（带 inbound 的 msgId）", sent?.msgId);

	// 出站也进转录：Hub 的转录视图（读 sessionFile）就靠这一条看到「我们发了什么」。
	const transcriptFile = path.join(stateDir, "qqbot-transcripts", `${peerId}.jsonl`);
	const transcriptDeadline = Date.now() + 5_000;
	let recorded: string | undefined;
	while (Date.now() < transcriptDeadline && recorded === undefined) {
		recorded = readAssistantText(transcriptFile, BODY);
		if (recorded === undefined) await Bun.sleep(100);
	}
	check(recorded === BODY, "出站那条也进了 peer 转录（assistant 条目）", transcriptFile);

	// 等 5s 确认这段没有任何模型轮次（agentInvoked:false 是文档口径，这里是行为上的复核）。
	await Bun.sleep(5_000);
	check(
		!frames.some(frame => frame.type === "agent_start"),
		"5s 内没有 agent_start（确实零模型轮次）",
	);
}

// ② 多行正文原样：引用只吃掉 peer 那个 token
if (peerId) {
	send({ id: "send-multiline", type: "prompt", message: `/qq send ${peerId} ${MULTILINE}` });
	try {
		await nextFrame(frame => frame.id === "send-multiline" && frame.type === "prompt_result", "send-multiline 完成");
	} catch (error) {
		check(false, "多行正文命令被接受", error instanceof Error ? error.message : String(error));
	}
	let multilineSent: string | undefined;
	const multilineDeadline = Date.now() + 15_000;
	while (Date.now() < multilineDeadline && multilineSent === undefined) {
		multilineSent = (await readOutbox()).map(record => record.text).find(text => text?.startsWith("第一行"));
		if (multilineSent === undefined) await Bun.sleep(200);
	}
	check(multilineSent === MULTILINE, "多行正文原样（换行/连续空格/行首缩进都在）", JSON.stringify(multilineSent));
}

// ③ 缺正文：用法回绝，且不发东西（引用能解析、正文为空才走这条）
if (peerId) {
	const beforeNoBody = (await readOutbox()).length;
	send({ id: "send-nobody", type: "prompt", message: `/qq send ${peerId}` });
	try {
		await nextNotify(`用法：/qq send ${peerId}`, "缺正文回绝");
		check(true, "缺正文时给出用法提示");
	} catch (error) {
		check(false, "缺正文时给出用法提示", error instanceof Error ? error.message : String(error));
	}
	check((await readOutbox()).length === beforeNoBody, "缺正文回绝路径没有发出任何消息");
}

// ④ 找不到 peer：可读回绝，且不发东西
const before = (await readOutbox()).length;
send({ id: "send-miss", type: "prompt", message: `/qq send qq-c2c-deadbeefdeadbeef ${BODY}` });
try {
	await nextNotify("找不到 QQ 会话", "回绝 notify");
	check(true, "找不到 peer 时给出可读回绝");
} catch (error) {
	check(false, "找不到 peer 时给出可读回绝", error instanceof Error ? error.message : String(error));
}
check((await readOutbox()).length === before, "回绝路径没有发出任何消息");

// ⑤ 含空格的别名：设得上、也当得引用（引用按最短命中前缀解析）
if (peerId) {
	send({ id: "alias-set", type: "prompt", message: `/qq alias ${peerId} 张三 老师` });
	try {
		await nextNotify(`已把 ${peerId} 标记为「张三 老师」`, "alias 回执");
		check(true, "含空格的别名可以设置");
	} catch (error) {
		check(false, "含空格的别名可以设置", error instanceof Error ? error.message : String(error));
	}
	send({ id: "send-alias", type: "prompt", message: "/qq send 张三 老师 别名引用也能发" });
	try {
		await nextNotify("已发送到", "别名发送回执");
		check(true, "用含空格的别名当引用发得出去");
	} catch (error) {
		check(false, "用含空格的别名当引用发得出去", error instanceof Error ? error.message : String(error));
	}
	let aliasSent: string | undefined;
	const aliasDeadline = Date.now() + 10_000;
	while (Date.now() < aliasDeadline && aliasSent === undefined) {
		aliasSent = (await readOutbox()).map(record => record.text).find(text => text === "别名引用也能发");
		if (aliasSent === undefined) await Bun.sleep(100);
	}
	check(aliasSent === "别名引用也能发", "别名引用没把正文开头的 token 当成引用", JSON.stringify(aliasSent));
}

proc.stdin.end();
await Promise.race([proc.exited, Bun.sleep(10_000).then(() => proc.kill())]);

console.log(failures.length === 0 ? "\nE2E(send) PASS" : `\nE2E(send) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
