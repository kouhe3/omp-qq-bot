/**
 * Agent Hub e2e：点 QQ peer 不能崩，且能看到**完整**消息。
 *
 * 用户报过两件事：
 *   1. 在 Hub 里点 peer → `undefined is not an object (evaluating
 *      'this.ctx.viewSession.agent.getPendingToolResults')`（替身被当真实 AgentSession）；
 *   2. 主会话的 irc 卡片正文有上限（`inbound-text.ts` 的 MAX_BODY_CHARS →「内容过长已截断」），
 *      长消息看不全。
 *
 * 断言：
 *   1. 双击 ← 打开 Hub，列表里有 peer 行；
 *   2. enter 打开它：不出现 JSC 崩溃；
 *   3. 长消息（> MAX_BODY_CHARS）在**卡片里被截断、在转录里完整**；
 *   4. enter 的落点按宿主能力断言：支持「转录端点」（`transcriptOnly`）的宿主打开转录视图并渲染出长消息结尾；
 *      18.4.x 落到聚焦路径 → 给出可读拒绝（不是 JSC 崩）。
 *
 * 运行：bun run test/e2e-hub.ts
 * 跑源码 checkout 的宿主（验证「转录端点」支持）：QQBOT_E2E_OMP=C:/tmp/oh-my-pi/packages/coding-agent/src/cli.ts
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

const PEER_ID = "qq-c2c-a1b2c3d4e5f6a7b8";
const MESSAGE_TAIL = "hub-transcript-marker-こんにちは-018f";
// 比入站卡片正文上限（inbound-text.ts 的 MAX_BODY_CHARS = 8000）更长：只有真读转录才能看全。
const MESSAGE = `${"长".repeat(8_300)}${MESSAGE_TAIL}`;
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

// 默认跑装好的 omp；`.ts` 覆盖值走 bun（源码 checkout，便于验证宿主侧改动）。
const ompOverride = process.env.QQBOT_E2E_OMP;
const ompCommand = ompOverride ? (ompOverride.endsWith(".ts") ? [process.execPath, ompOverride] : [ompOverride]) : ["omp"];
console.log(`e2e(hub) 宿主：${ompCommand.join(" ")}`);
const pipe = `\\\\.\\pipe\\qqbot-e2e-hub-${Date.now()}`;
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

/** 双击 ← 开 Hub，直到 listing 里出现目标 peer；返回此时的整帧文本。 */
async function openHubWithPeer(timeoutMs: number): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		await keys("left");
		await Bun.sleep(120);
		await keys("left");
		const joined = await waitUntil(text => /agents|roster/i.test(text) && text.includes(PEER_ID), 3_000);
		if (joined.includes(PEER_ID) && /agents|roster/i.test(joined)) return joined;
		if (Date.now() >= deadline) return joined;
		// 手势没生效：关掉可能已打开的 Hub，重试。
		await keys("escape");
		await Bun.sleep(500);
	}
}

/** 在已打开的 Hub 里把光标移到 peer 行并 enter；返回 enter 之后的整帧文本。 */
async function openSelectedPeer(): Promise<string> {
	for (let attempt = 0; attempt < 12; attempt++) {
		const current = await frame();
		if (current.some(line => /[▸>›]/.test(line.slice(0, 3)) && line.includes(PEER_ID))) break;
		await keys("j");
		await Bun.sleep(300);
	}
	await keys("enter");
	await Bun.sleep(2_500);
	return (await frame()).join("\n");
}

/** 回到空编辑器：斜杠命令要打在编辑器里，覆盖层（Hub/转录视图）会把粘贴与回车吃掉。 */
async function closeOverlays(): Promise<string> {
	let joined = "";
	for (let attempt = 0; attempt < 10; attempt++) {
		joined = (await frame()).join("\n");
		if (!/agents|roster/i.test(joined) && joined.includes("❯")) return joined;
		await keys("escape");
		await Bun.sleep(400);
	}
	return joined;
}

/** 在编辑器里跑一条斜杠命令，等到它自己的输出出现（或超时）再返回整帧。 */
async function runSlashCommand(text: string, appeared: (joined: string) => boolean): Promise<string> {
	await closeOverlays();
	await req({ op: "paste", text });
	await keys("enter");
	return waitUntil(appeared, 20_000);
}

// 渠道就绪（状态栏那一格由扩展写）再发入站：否则 /ping 会撞上还没装配好的渠道。
await waitUntil(joined => joined.includes("QQ "), 60_000);

// ① 一条 /ping：命令层就地回（不起模型轮次），只把 peer 登记进 registry。
writeFileSync(
	path.join(mockDir, "inbox", "001.json"),
	JSON.stringify({ scope: "c2c", targetId: "A1B2C3D4E5F6A7B8", content: "/ping", messageId: "hub-1" }),
);
const opening = await openHubWithPeer(45_000);
const lines = opening.split("\n");
check(
	/agents|roster/i.test(opening),
	"双击 ← 打开了 Agent Hub",
	lines.filter(line => line.trim()).slice(-2).join(" | ").slice(0, 120),
);
check(
	opening.includes(PEER_ID),
	"Hub 列表里有 QQ peer 行",
	`row=${lines.findIndex(line => line.includes(PEER_ID))}`,
);
await keys("escape");
await Bun.sleep(600);

// ② 空闲状态下点 peer：本版 omp 的 ⏎ 是聚焦实时会话 → 明确拒绝，不是 JSC 崩。
await openHubWithPeer(30_000);
const after = await openSelectedPeer();
check(!after.includes("undefined is not an object"), "点 peer 不再触发 JSC 崩溃");
check(!after.includes("cost.total"), "点 peer 时转录渲染没有抛错（usage 形状见 README §6.5）");
// 宿主能力探测：支持「转录端点」的宿主直接开转录视图，未支持的（18.4.x）落到聚焦路径的拒绝。
const refusedEnter = after.includes("外部渠道端点");
const viewerTitle = new RegExp(`Agent Hub\\s*·\\s*${PEER_ID}`);
check(
	refusedEnter || viewerTitle.test(after),
	refusedEnter
		? "宿主未支持 transcriptOnly（18.4.x）：⏎ 给出可读拒绝，而不是崩"
		: "宿主支持 transcriptOnly：⏎ 打开 peer 的转录视图",
	(after.split("\n").find(line => line.includes("外部渠道端点") || viewerTitle.test(line)) ?? "(未出现)").trim().slice(0, 120),
);
await keys("escape");
await Bun.sleep(600);

// ③ 长消息（超过卡片正文上限）：转录要完整，卡片会被截断。
writeFileSync(
	path.join(mockDir, "inbox", "002.json"),
	JSON.stringify({ scope: "c2c", targetId: "A1B2C3D4E5F6A7B8", content: MESSAGE, messageId: "hub-2" }),
);
const transcriptFile = path.join(stateDir, "qqbot-transcripts", `${PEER_ID}.jsonl`);
const deadline = Date.now() + 90_000;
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

// ③b 宿主支持「转录端点」时：⏎ 要真的把这份文件渲染出来（含卡片里看不到的结尾）。
if (refusedEnter) {
	console.log("SKIP Hub ⏎ 转录视图断言：本版 omp 未支持 transcriptOnly（见 README §6.5）");
} else {
	await openHubWithPeer(30_000);
	await openSelectedPeer();
	const viewerFrame = await waitUntil(joined => joined.includes(MESSAGE_TAIL), 20_000);
	check(!viewerFrame.includes("cost.total"), "Hub 转录视图渲染没有抛错（usage 形状见 README §6.5）");
	check(
		viewerFrame.includes(MESSAGE_TAIL),
		"Hub ⏎ 的转录视图里能看到那条长消息的结尾",
		viewerFrame.split("\n").find(line => line.includes(MESSAGE_TAIL))?.trim().slice(0, 80) ?? "(未出现)",
	);
	await keys("escape");
	await closeOverlays();
}

// ④ 人要看**完整**消息的直接入口：/qq log（卡片正文有 8000 字符上限，转录没有）。
const logged = await runSlashCommand(`/qq log ${PEER_ID}`, joined => joined.includes("[qq] "));
// 断言 /qq log **自己的输出**（头部说明了完整转录路径），而不是撞上主会话卡片里的同一条正文。
const logLine = logged.split("\n").find(line => line.includes("[qq] "));
check(
	logged.includes("完整转录：") && logLine !== undefined,
	"「/qq log <peer>」打印转录（长正文按条截断 + 给出完整文件路径）",
	(logLine !== undefined ? `${logLine.includes("本条见文件") ? "含截断提示·" : ""}${logLine.trim().slice(0, 80)}` : "(没有 /qq log 输出)"),
);

// ⑤ 人要在 TUI 里查命令清单：/qq help（之前只能看命令面板的描述行）。
const help = await runSlashCommand("/qq help", joined => joined.includes("/qq 子命令："));
check(
	help.includes("/qq 子命令：") && help.includes("- log <peer>"),
	"「/qq help」列出全部子命令",
	help.split("\n").find(line => line.includes("- log <peer>"))?.trim().slice(0, 120) ?? "(未出现)",
);

// ⑥ 同一能力在三个面同名：/qq list（人）· /list（QQ 侧）· qq list（模型）。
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

console.log(failures.length === 0 ? "\nE2E(hub) PASS" : `\nE2E(hub) FAIL（${failures.length}）：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
