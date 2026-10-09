/**
 * 真 TUI e2e：人怎么看 QQ 消息 + 完整消息在哪儿。
 *
 * 断言（都跑在真渲染器上，不用 sleep 固定值）：
 *   1. `/ping` 入站只登记会话（命令层就地回，不起模型轮次）；
 *   2. 超过注入正文上限的长消息：**转录文件**里是完整原文，而主会话卡片被截断
 *      ——这就是「要原文得走 /qq log」的原因；
 *   3. `/qq log <peer>`（人）打印转录并给出完整文件路径；
 *   4. `/qq help`、`/qq list` 能看到子命令与会话清单。
 *
 * 注意：本扩展不再把 QQ 会话注册成 omp peer（上游 IRC 面不是给渠道准备的），
 * 所以 Agent Hub 里**没有** QQ 行——看消息的入口是 /qq log 与 qq 工具。
 *
 * 运行：bun run test/e2e-log.ts（需要本机已装 omp 且扩展已加载）
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

const PEER_TARGET = "A1B2C3D4E5F6A7B8";
const PEER_ID = `qq-c2c-${PEER_TARGET.toLowerCase()}`;
const MESSAGE_TAIL = "log-transcript-marker-こんにちは-018f";
// 比注入正文上限（inbound-text.ts 的 MAX_BODY_CHARS = 8000）更长：只有真读转录才能看全。
const MESSAGE = `${"长".repeat(8_300)}${MESSAGE_TAIL}`;
const failures: string[] = [];
const check = (ok: boolean, description: string, detail = ""): void => {
	console.log(`${ok ? "PASS" : "FAIL"} ${description}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(description);
};

const root = mkdtempSync(path.join(os.tmpdir(), "qqbot-e2e-log-"));
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
const inboxDir = path.join(mockDir, "inbox");
mkdirSync(inboxDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });
console.log(`e2e(log) 目录：${root}`);

// 默认跑装好的 omp；`.ts` 覆盖值走 bun（源码 checkout，便于验证宿主侧改动）。
const ompOverride = process.env.QQBOT_E2E_OMP;
const ompCommand = ompOverride ? (ompOverride.endsWith(".ts") ? [process.execPath, ompOverride] : [ompOverride]) : ["omp"];
console.log(`e2e(log) 宿主：${ompCommand.join(" ")}`);
const pipe = `\\\\.\\pipe\\qqbot-e2e-log-${Date.now()}`;
const proc = Bun.spawn(ompCommand, {
	cwd: root,
	// 隔离机器上真实的 <agentDir>/qqbot.json（指到不存在的路径＝全默认）。
	env: {
		...process.env,
		OMP_TUI_DEBUG: pipe,
		QQBOT_TRANSPORT: "mock",
		QQBOT_MOCK_DIR: mockDir,
		QQBOT_STATE_DIR: stateDir,
		QQBOT_CONFIG_PATH: path.join(root, "no-qqbot.json"),
	},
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
/** 整份文档（含已滚出视口的卡片）：断言长消息卡片被截断时要看它。 */
const document = async (): Promise<string> => ((await req({ op: "frame" })).lines ?? []).join("\n");
const keys = (value: string) => req({ op: "keys", keys: value });

/**
 * 轮询等到整帧满足条件再断言。宿主的启动/异步刷新都不保证「睡固定时长就绪」——
 * 源码 checkout（bun 直跑 TS）比装好的 `omp` 慢得多，固定 sleep 会偶发只看到空编辑器那一帧。
 */
async function waitUntil(predicate: (joined: string) => boolean, timeoutMs: number): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let joined = "";
	while (true) {
		joined = (await frame()).join("\n");
		if (predicate(joined)) return joined;
		if (Date.now() >= deadline) break;
		await Bun.sleep(300);
	}
	// 超时一定伴随一条 FAIL：把当前帧尾部打出来，省得再回来加日志。
	console.log(`waitUntil 超时（${timeoutMs}ms），当前帧末尾：\n${joined.split("\n").filter(line => line.trim()).slice(-8).join("\n")}`);
	return joined;
}

/** 在编辑器里跑一条斜杠命令，等到它自己的输出出现（或超时）再返回整帧。 */
async function runSlashCommand(text: string, appeared: (joined: string) => boolean): Promise<string> {
	await req({ op: "paste", text });
	await keys("enter");
	return waitUntil(appeared, 20_000);
}

// 渠道就绪（状态栏那一格由扩展写）再发入站：否则 /ping 会撞上还没装配好的渠道。
await waitUntil(joined => joined.includes("QQ "), 60_000);

// ① 一条 /ping：命令层就地回（不起模型轮次），只把会话登记下来。
writeFileSync(
	path.join(inboxDir, "001.json"),
	JSON.stringify({ scope: "c2c", targetId: PEER_TARGET, content: "/ping", messageId: "log-1" }),
);
const peersFile = path.join(stateDir, "qqbot-peers.json");
let peersWritten = "";
const peerDeadline = Date.now() + 30_000;
while (Date.now() < peerDeadline && !peersWritten.includes(PEER_ID)) {
	try {
		peersWritten = await Bun.file(peersFile).text();
	} catch {
		peersWritten = "";
	}
	if (!peersWritten.includes(PEER_ID)) await Bun.sleep(300);
}
check(peersWritten.includes(PEER_ID), `命令入站把会话写进 QQBOT_STATE_DIR（${PEER_ID}）`, peersFile);

// ② 长消息：转录要完整，注入主会话的卡片要截断。
writeFileSync(
	path.join(inboxDir, "002.json"),
	JSON.stringify({ scope: "c2c", targetId: PEER_TARGET, content: MESSAGE, messageId: "log-2" }),
);
const transcriptFile = path.join(stateDir, "qqbot-transcripts", `${PEER_ID}.jsonl`);
const deadline = Date.now() + 60_000;
const readTranscript = async (): Promise<string> => {
	try {
		return await Bun.file(transcriptFile).text();
	} catch {
		return "";
	}
};
// 等「文件里出现这条原文」而不是「文件存在」：/ping 的回复会先把文件建出来。
let transcriptText = "";
while (Date.now() < deadline) {
	transcriptText = await readTranscript();
	if (transcriptText.includes(MESSAGE)) break;
	await Bun.sleep(500);
}
check(existsSync(transcriptFile), "peer 的转录文件由真实消息产生", transcriptFile);
check(transcriptText.includes(MESSAGE), "转录里是该条消息的完整原文（8300+ 字符）");
check(
	transcriptText.includes(MESSAGE_TAIL),
	"转录里有那条消息的结尾（没有在 8000 处被截断）",
	`转录长度=${transcriptText.length}`,
);
const doc = await document();
check(
	doc.includes("内容过长已截断"),
	"注入主会话的正文被截断（所以人/模型看原文必须走 /qq log）",
	doc.split("\n").find(line => line.includes("内容过长已截断"))?.trim().slice(0, 60) ?? "(未出现)",
);
check(doc.includes("qq:incoming"), "主会话里是 qq:incoming 卡片（不再是宿主 irc:incoming）");

// ③ 人要看**完整**消息的直接入口：/qq log（卡片正文有 8000 字符上限，转录没有）。
const logged = await runSlashCommand(`/qq log ${PEER_ID}`, joined => joined.includes("[qq] "));
// 断言 /qq log **自己的输出**（头部说明了完整转录路径），而不是撞上主会话卡片里的同一条正文。
const logLine = logged.split("\n").find(line => line.includes("[qq] "));
check(
	logged.includes("完整转录：") && logLine !== undefined,
	"「/qq log <peer>」打印转录（长正文按条截断 + 给出完整文件路径）",
	logLine?.trim().slice(0, 100) ?? "(没有 /qq log 输出)",
);

// ④ 人要在 TUI 里查命令清单：/qq help。
const help = await runSlashCommand("/qq help", joined => joined.includes("/qq 子命令："));
check(
	help.includes("/qq 子命令：") && help.includes("- log <peer>"),
	"「/qq help」列出全部子命令",
	help.split("\n").find(line => line.includes("- log <peer>"))?.trim().slice(0, 120) ?? "(未出现)",
);

// ⑤ 同一能力在三个面同名：/qq list（人）· /list（QQ 侧）· qq list（模型）。
// 等「peer 行 + 最近活跃」而不是只要头部：`/qq help` 的介绍文本里也有「已知 QQ 会话」四个字，
// 只等头部会立刻命中上一条命令的输出，随后断言的行还没画出来。
const listed = await runSlashCommand("/qq list", joined =>
	joined.split("\n").some(line => line.includes(PEER_ID) && line.includes("最近活跃")),
);
// 认 /qq list **自己的输出**（共享格式化里有「最近活跃」），别撞上主会话的卡片标题。
const listedLine = listed.split("\n").find(line => line.includes(PEER_ID) && line.includes("最近活跃"));
check(
	listed.includes("已知 QQ 会话") && listedLine !== undefined,
	"「/qq list」列出会话（与工具 action list 同名同格式）",
	listedLine?.trim().slice(0, 120) ?? "(未出现)",
);

await req({ op: "quit" });
await Bun.sleep(400);
proc.kill();

console.log(failures.length === 0 ? "\nE2E(log) PASS" : `\nE2E(log) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
