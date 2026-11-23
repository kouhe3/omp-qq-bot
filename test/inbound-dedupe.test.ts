/**
 * 入站幂等：QQ 重推同一条消息时只能当一次。
 *
 * 两个键分别钉住两类重投（见 src/inbound-dedupe.ts）：同一 `messageId` 的原样重推，
 * 和换了新 id、但原始 timestamp 与正文没变的补投。反例同样要钉住——同一句话在不同
 * 时间戳下是两条真消息，不能被合并。
 */
import { describe, expect, test } from "bun:test";
import { InboundDedupe, inboundKeys } from "../src/inbound-dedupe";
import type { InboundEvent } from "../src/types";

const base: InboundEvent = {
	scope: "c2c",
	targetId: "AABB",
	senderId: "AABB",
	content: "ping",
	messageId: "m1",
	timestamp: 1_000,
};

describe("InboundDedupe", () => {
	test("同一个 messageId：第一次接受，第二次拒绝", () => {
		const dedupe = new InboundDedupe();
		expect(dedupe.accept(base)).toBe(true);
		expect(dedupe.accept({ ...base })).toBe(false);
	});

	test("换了新 messageId，但同发送者/同时间戳/同正文：仍算重复", () => {
		const dedupe = new InboundDedupe();
		expect(dedupe.accept(base)).toBe(true);
		expect(dedupe.accept({ ...base, messageId: "m1-resend" })).toBe(false);
	});

	test("同一句话、不同时间戳：是两条真消息", () => {
		const dedupe = new InboundDedupe();
		expect(dedupe.accept(base)).toBe(true);
		expect(dedupe.accept({ ...base, messageId: "m2", timestamp: base.timestamp + 1 })).toBe(true);
	});

	test("没有 messageId 时退化成内容指纹", () => {
		const dedupe = new InboundDedupe();
		const noId = { ...base, messageId: "" };
		expect(inboundKeys(noId)).toHaveLength(1);
		expect(dedupe.accept(noId)).toBe(true);
		expect(dedupe.accept({ ...noId })).toBe(false);
	});

	test("TTL 到点后重新接受", () => {
		let now = 0;
		const dedupe = new InboundDedupe({ ttlMs: 1_000, now: () => now });
		expect(dedupe.accept(base)).toBe(true);
		now = 999;
		expect(dedupe.accept(base)).toBe(false);
		now = 1_000;
		expect(dedupe.accept(base)).toBe(true);
	});

	test("容量上限：丢最旧的，最新的仍然拦住重复", () => {
		const dedupe = new InboundDedupe({ maxEntries: 2 });
		const first = { ...base, messageId: "first" };
		const second = { ...base, messageId: "second", timestamp: base.timestamp + 10 };
		expect(dedupe.accept(first)).toBe(true);
		expect(dedupe.accept(second)).toBe(true);
		// 一条消息占 2 个键：第二组进来就把第一组挤掉了，first 再来会被当成新消息。
		expect(dedupe.accept(first)).toBe(true);
		expect(dedupe.accept(first)).toBe(false);
		// 反过来 second 被这次重插挤掉：容量是硬上限，只保最近的一批。
		expect(dedupe.accept(second)).toBe(true);
	});
});