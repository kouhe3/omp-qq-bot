import { describe, expect, test } from "bun:test";
import { lastAssistantText, ReplyGuard, runReplyFallback, shouldRunReplyFallback } from "../src/reply-guard";
import { silentLogger } from "../src/log";

/** 组装一份可控的兜底依赖。 */
function fallbackDeps(mode: "remind" | "relay" | "off", send?: (peerId: string, text: string) => Promise<void>) {
	const guard = new ReplyGuard();
	const sent: { peerId: string; text: string }[] = [];
	const notified: string[] = [];
	return {
		guard,
		sent,
		notified,
		deps: {
			mode,
			guard,
			logger: silentLogger,
			sendText: async (peerId: string, text: string) => {
				if (send) return send(peerId, text);
				sent.push({ peerId, text });
			},
			notify: (content: string) => {
				notified.push(content);
			},
		},
	};
}

describe("ReplyGuard", () => {
	test("登记待回复，出站后清掉", () => {
		const guard = new ReplyGuard();
		guard.markAwaitingReply("qq-c2c-a", "m1");
		expect(guard.size()).toBe(1);
		expect(guard.pendingPeers()).toEqual(["qq-c2c-a"]);
		guard.clear("qq-c2c-a");
		expect(guard.size()).toBe(0);
	});

	test("同一个 peer 只保留最新入站", () => {
		const guard = new ReplyGuard();
		guard.markAwaitingReply("qq-c2c-a", "m1");
		guard.markAwaitingReply("qq-c2c-a", "m2");
		expect(guard.size()).toBe(1);
		expect(guard.takeAll()[0]?.messageId).toBe("m2");
	});

	test("takeForReminder 只取没提醒过的；归还后不再被取", () => {
		const guard = new ReplyGuard();
		guard.markAwaitingReply("qq-c2c-a", "m1");
		const first = guard.takeForReminder();
		expect(first.map(entry => entry.peerId)).toEqual(["qq-c2c-a"]);
		guard.putBackReminded(first);
		expect(guard.size()).toBe(1);
		expect(guard.takeForReminder()).toEqual([]);
		// 新入站重置提醒状态
		guard.markAwaitingReply("qq-c2c-a", "m2");
		expect(guard.takeForReminder().map(entry => entry.messageId)).toEqual(["m2"]);
	});

	test("出站后归还的条目也不会被再次提醒", () => {
		const guard = new ReplyGuard();
		guard.markAwaitingReply("qq-c2c-a", "m1");
		guard.putBackReminded(guard.takeForReminder());
		guard.clear("qq-c2c-a");
		expect(guard.takeForReminder()).toEqual([]);
		expect(guard.size()).toBe(0);
	});

	test("超出上限时淘汰最旧的等待者", () => {
		const guard = new ReplyGuard({ limit: 2 });
		guard.markAwaitingReply("a", "m1");
		guard.markAwaitingReply("b", "m2");
		guard.markAwaitingReply("c", "m3");
		expect(guard.pendingPeers()).toEqual(["b", "c"]);
	});
});

describe("lastAssistantText", () => {
	test("取最后一段 assistant 文本（字符串 content）", () => {
		expect(
			lastAssistantText([
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "第一轮" },
				{ role: "assistant", content: "最后一轮" },
			]),
		).toBe("最后一轮");
	});

	test("内容块数组只取 text 块", () => {
		expect(
			lastAssistantText([
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "内部推理" },
						{ type: "text", text: "答案第一行" },
						{ type: "text", text: "答案第二行" },
					],
				},
			]),
		).toBe("答案第一行\n答案第二行");
	});

	test("纯工具调用轮不误发（返回 undefined）", () => {
		expect(lastAssistantText([{ role: "assistant", content: [{ type: "toolCall", name: "write" }] }])).toBeUndefined();
		expect(lastAssistantText([{ role: "assistant", content: "   " }])).toBeUndefined();
		expect(lastAssistantText([])).toBeUndefined();
	});

	test("末尾是工具调用时回退到最近一段有正文的助手消息（宁可发出去也别让人干等）", () => {
		expect(
			lastAssistantText([
				{ role: "assistant", content: "早先说过的话" },
				{ role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
			]),
		).toBe("早先说过的话");
	});
});

describe("runReplyFallback", () => {
	test("relay：把该轮正文代发给还在等的 peer，并清空等待", async () => {
		const h = fallbackDeps("relay");
		h.guard.markAwaitingReply("qq-c2c-a", "m1");
		h.guard.markAwaitingReply("qq-group-g", "m2");
		expect(await runReplyFallback(h.deps, "pong")).toBe("relayed");
		expect(h.sent).toEqual([
			{ peerId: "qq-c2c-a", text: "pong" },
			{ peerId: "qq-group-g", text: "pong" },
		]);
		expect(h.guard.size()).toBe(0);
	});

	test("relay：没有正文时不发空消息，但也不留等待标记", async () => {
		const h = fallbackDeps("relay");
		h.guard.markAwaitingReply("qq-c2c-a", "m1");
		expect(await runReplyFallback(h.deps, undefined)).toBe("logged");
		expect(h.sent).toEqual([]);
		expect(h.guard.size()).toBe(0);
	});

	test("relay：单个 peer 发送失败不影响其它 peer", async () => {
		let calls = 0;
		const h = fallbackDeps("relay", async () => {
			calls += 1;
			if (calls === 1) throw new Error("该会话发送失败");
		});
		h.guard.markAwaitingReply("qq-c2c-a", "m1");
		h.guard.markAwaitingReply("qq-c2c-b", "m2");
		expect(await runReplyFallback(h.deps, "pong")).toBe("relayed");
		expect(calls).toBe(2);
	});

	test("remind：同一个入站只提醒一次", async () => {
		const h = fallbackDeps("remind");
		h.guard.markAwaitingReply("qq-c2c-a", "m1");
		expect(await runReplyFallback(h.deps, "正文不给对方")).toBe("reminded");
		expect(h.notified).toHaveLength(1);
		expect(h.notified[0]).toContain("qq-c2c-a");
		expect(h.sent).toEqual([]);
		expect(await runReplyFallback(h.deps, "再一次")).toBe("none");
		expect(h.notified).toHaveLength(1);
	});

	test("off：只记日志，不代发也不提醒", async () => {
		const h = fallbackDeps("off");
		h.guard.markAwaitingReply("qq-c2c-a", "m1");
		expect(await runReplyFallback(h.deps, "pong")).toBe("logged");
		expect(h.sent).toEqual([]);
		expect(h.notified).toEqual([]);
	});

	test("没有等待者时直接返回 none", async () => {
		for (const mode of ["relay", "remind", "off"] as const) {
			const h = fallbackDeps(mode);
			expect(await runReplyFallback(h.deps, "pong")).toBe("none");
		}
	});
});

describe("shouldRunReplyFallback", () => {
	test("终态 settle 兜底", () => {
		expect(shouldRunReplyFallback({})).toBe(true);
		expect(shouldRunReplyFallback({ willContinue: false })).toBe(true);
	});

	test("等后台任务（awaitingAsyncWork）也算停下：必须兜底", () => {
		expect(shouldRunReplyFallback({ willContinue: true, awaitingAsyncWork: true })).toBe(true);
	});

	test("agent 自己排好的后续（重试/压缩/提醒）跳过", () => {
		expect(shouldRunReplyFallback({ willContinue: true })).toBe(false);
		expect(shouldRunReplyFallback({ willContinue: true, awaitingAsyncWork: false })).toBe(false);
	});
});

describe("runReplyFallback：等后台任务的那次 settle", () => {
	test("remind 照常提醒（对方不能跟着等 bg job）", async () => {
		const h = fallbackDeps("remind");
		h.guard.markAwaitingReply("qq-c2c-a", "m1");
		expect(await runReplyFallback(h.deps, "我先跑一下", { awaitingAsyncWork: true })).toBe("reminded");
		expect(h.notified).toHaveLength(1);
		expect(h.sent).toEqual([]);
		// 提醒过但没被清掉：任务结束后的终态还能继续兜底/等模型回复。
		expect(h.guard.size()).toBe(1);
	});

	test("relay 不代发，待回复留给终态（避免把「稍等」当成答案）", async () => {
		const h = fallbackDeps("relay");
		h.guard.markAwaitingReply("qq-c2c-a", "m1");
		expect(await runReplyFallback(h.deps, "我先跑一下，稍等", { awaitingAsyncWork: true })).toBe("none");
		expect(h.sent).toEqual([]);
		expect(h.guard.size()).toBe(1);
		// 任务结束、真正的一轮跑完后，答案才会发出去。
		expect(await runReplyFallback(h.deps, "任务跑完了：结果 42")).toBe("relayed");
		expect(h.sent).toEqual([{ peerId: "qq-c2c-a", text: "任务跑完了：结果 42" }]);
	});
});
