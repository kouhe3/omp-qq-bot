/**
 * 扩展入口的 `agent_end` 兜底接线（真扩展代码 + mock 传输层，不碰网络/模型）。
 *
 * 钉住的既有缺陷：宿主把「等后台任务（bg job）」也报成 `willContinue: true`，
 * 旧逻辑直接跳过兜底 → QQ 对方一直收不到提醒。宿主用 `awaitingAsyncWork` 区分
 * 这种 yield，扩展必须照常兜底；只有 agent 自己排好的后续才跳过。
 *
 * 时间由测试自己驱动：ctx 上的定时器只登记不自动跑，轮询由 `pump` 手动触发，
 * 不依赖真实等待。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "@oh-my-pi/pi-coding-agent";
import registerQqExtension from "../index";

const root = path.join(os.tmpdir(), `qqbot-agent-end-${Date.now()}`);
const agentDir = path.join(root, "agent");
const mockDir = path.join(root, "mock");
const stateDir = path.join(root, "state");
const inbox = path.join(mockDir, "inbox");
mkdirSync(inbox, { recursive: true });
mkdirSync(agentDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });
writeFileSync(
	path.join(agentDir, "qqbot.json"),
	JSON.stringify({ transport: "mock", mockDir, stateDir, replyFallback: "remind" }),
	"utf8",
);

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

interface SentMessage {
	message: { customType: string; content: string };
	options: { deliverAs?: string };
}

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const sent: SentMessage[] = [];
const noop = (): void => {};

/** 手动时钟：mock 传输层的轮询与状态栏刷新都从这里取定时器。 */
const scheduled = new Map<number, () => void>();
let nextTimerId = 1;

const pi = {
	pi: {
		getAgentDir: () => agentDir,
		AgentRegistry: { global: () => ({ get: () => undefined }) },
		MAIN_AGENT_ID: "main",
	},
	zod: z,
	logger: { info: noop, warn: noop, error: noop, debug: noop },
	on: (name: string, handler: (...args: unknown[]) => unknown) => {
		handlers.set(name, handler);
	},
	sendMessage: (message: SentMessage["message"], options: SentMessage["options"]) => {
		sent.push({ message, options });
	},
	registerTool: noop,
	registerCommand: noop,
	setLabel: noop,
	getCommands: () => [],
};

const ctx = {
	agent: { kind: "main" },
	ui: { setStatus: noop, notify: noop },
	setInterval: (fn: () => void) => {
		const id = nextTimerId++;
		scheduled.set(id, fn);
		return id;
	},
	clearTimer: (id: number) => {
		scheduled.delete(id);
	},
};

const inbound = (messageId: string, content: string): void => {
	writeFileSync(
		path.join(inbox, `${messageId}.json`),
		JSON.stringify({
			scope: "c2c",
			targetId: "AABBCCDDEEFF0011",
			senderId: "AABBCCDDEEFF0011",
			content,
			messageId,
		}),
		"utf8",
	);
};

/** 依次跑一遍登记的定时器并让出微任务，直到条件成立（不等待真实时间）。 */
async function pump(condition: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		// 复制一份：回调里可能登记/清理定时器。
		for (const callback of [...scheduled.values()]) callback();
		for (let step = 0; step < 8; step += 1) await Promise.resolve();
		if (condition()) return;
	}
	throw new Error(`等待超时：${what}`);
}

const inboundCount = (): number => sent.filter(entry => entry.message.customType === "qq:incoming").length;
const reminders = (): SentMessage[] => sent.filter(entry => entry.message.customType === "qq:reply-reminder");
const agentEnd = (event: Record<string, unknown>): Promise<unknown> =>
	handlers.get("agent_end")!(event, ctx) as Promise<unknown>;

const messages = [{ role: "assistant", content: [{ type: "text", text: "我先跑一下任务" }] }];

// 扩展工厂是同步注册；session_start 之后 mock 传输层才开始扫 inbox。
(registerQqExtension as unknown as (api: unknown) => void)(pi);

describe("agent_end 兜底接线", () => {
	test("session_start 后入站登记等待回复", async () => {
		await handlers.get("session_start")!({}, ctx);
		inbound("m-1", "在吗");
		await pump(() => inboundCount() === 1, "入站注入宿主");
		expect(inboundCount()).toBe(1);
	});

	test("agent 自己排好的后续（只有 willContinue）不提醒", async () => {
		await agentEnd({ messages, willContinue: true });
		expect(reminders()).toHaveLength(0);
	});

	test("等后台任务（awaitingAsyncWork）照常提醒，且以 aside 注入", async () => {
		await agentEnd({ messages, willContinue: true, awaitingAsyncWork: true });
		expect(reminders()).toHaveLength(1);
		expect(reminders()[0]?.message.content).toContain("qq-c2c-aabbccddeeff0011");
		expect(reminders()[0]?.options.deliverAs).toBe("aside");
	});

	test("新入站后 bg yield 再次提醒；同一个入站不会重复提醒", async () => {
		inbound("m-2", "还在吗");
		await pump(() => inboundCount() === 2, "第二条入站注入");
		await agentEnd({ messages, willContinue: true, awaitingAsyncWork: true });
		expect(reminders()).toHaveLength(2);
		await agentEnd({ messages, willContinue: true, awaitingAsyncWork: true });
		expect(reminders()).toHaveLength(2);
	});

	test("shutdown 释放渠道", async () => {
		await handlers.get("session_shutdown")!({}, ctx);
		expect(scheduled.size).toBe(0);
	});
});
