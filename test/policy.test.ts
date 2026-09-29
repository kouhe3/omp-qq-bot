import { describe, expect, test } from "bun:test";
import type { QqBotConfig } from "../src/config";
import { decideInbound } from "../src/policy";
import type { InboundEvent } from "../src/types";

function config(overrides: Partial<QqBotConfig> = {}): QqBotConfig {
	return {
		markdown: false,
		transport: "mock",
		stateDir: "<test>",
		groups: "*",
		requireMention: true,
		groupHistory: 5,
		peerLimit: 200,
		commands: { enabled: true, inGroups: false, allowFrom: [], forward: [], panel: false },
		replyFallback: "remind",
		configPath: "<test>/qqbot.json",
		configured: false,
		...overrides,
	};
}

function inbound(overrides: Partial<InboundEvent> = {}): InboundEvent {
	return {
		scope: "c2c",
		targetId: "USER_OPENID",
		senderId: "USER_OPENID",
		content: "hi",
		messageId: "m1",
		timestamp: 1_700_000_000_000,
		...overrides,
	};
}

describe("decideInbound", () => {
	test("私聊只要有内容就响应，不需要 @", () => {
		expect(decideInbound(config(), inbound()).accept).toBe(true);
	});

	test("私聊空内容（无附件）丢弃", () => {
		expect(decideInbound(config(), inbound({ content: "   " }))).toEqual({ accept: false, reason: "empty" });
	});

	test("私聊只有附件也响应", () => {
		const event = inbound({ content: "", attachments: [{ contentType: "image/png", url: "https://x/y.png" }] });
		expect(decideInbound(config(), event).accept).toBe(true);
	});

	test("群聊默认要求 @机器人", () => {
		const event = inbound({ scope: "group", targetId: "G1", mentioned: false });
		expect(decideInbound(config(), event).accept).toBe(false);
		expect(decideInbound(config(), { ...event, mentioned: true }).accept).toBe(true);
	});

	test("关掉 requireMention 后群聊普通消息也响应", () => {
		const event = inbound({ scope: "group", targetId: "G1", mentioned: false });
		expect(decideInbound(config({ requireMention: false }), event).accept).toBe(true);
	});

	test("群白名单按 openid 精确匹配、大小写不敏感", () => {
		const allowed = config({ groups: ["GAbc"] });
		expect(decideInbound(allowed, inbound({ scope: "group", targetId: "gabc", mentioned: true })).accept).toBe(true);
		expect(decideInbound(allowed, inbound({ scope: "group", targetId: "Gother", mentioned: true })).accept).toBe(false);
	});

	test("空群白名单等于只收私聊", () => {
		const onlyC2c = config({ groups: [] });
		expect(decideInbound(onlyC2c, inbound({ scope: "group", targetId: "G1", mentioned: true })).accept).toBe(false);
		expect(decideInbound(onlyC2c, inbound()).accept).toBe(true);
	});
});
