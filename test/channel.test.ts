/**
 * 渠道层出网预算：**transport.start() 永不 resolve 也不能把调用方挂死**。
 *
 * 这是线上事故的回归测试：SDK 的 `QQBot.start()` 契约是「在 stop 前一直挂着」，
 * 直接 await 它会让扩展的 session_start / 命令 handler 撞宿主 30s 硬超时
 * （`handler timed out after 30000ms`）。渠道层现在给每类出网调用都套了上限。
 */
import { describe, expect, test } from "bun:test";
import { QqChannel } from "../src/channel";
import type { QqBotConfig } from "../src/config";
import { silentLogger } from "../src/log";
import type { PeerDirectory, PeerRecord } from "../src/peers";
import type { MediaSource, QqTransport } from "../src/types";

const PEER: PeerRecord = { id: "qq-c2c-abc", scope: "c2c", targetId: "ABC", displayName: "QQ私聊 ABC", lastSeen: 0 };

function config(): QqBotConfig {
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
		configured: true,
	};
}

function peers(): PeerDirectory {
	return {
		ensure: () => PEER,
		resolve: () => PEER,
		list: () => [PEER],
		touch: () => {},
		alias: () => true,
		serialize: () => ({ version: 1, peers: [PEER] }),
	} as unknown as PeerDirectory;
}

const NEVER = new Promise<never>(() => {});

function channelWith(transport: Partial<QqTransport>, timeouts: { start?: number; send?: number; stop?: number } = {}) {
	const full: QqTransport = {
		kind: "mock",
		start: async () => {},
		stop: async () => {},
		sendText: async () => {},
		sendMedia: async (_target, _media: MediaSource & { kind: string }) => {},
		...transport,
	};
	return new QqChannel({
		config: config(),
		transport: full,
		peers: peers(),
		deliver: async () => true,
		logger: silentLogger,
		timeouts,
	});
}

describe("QqChannel 出网预算", () => {
	test("transport.start() 永不 resolve：有界失败，而不是挂死", async () => {
		const channel = channelWith({ start: () => NEVER }, { start: 50 });
		const started = Date.now();
		expect(channel.start()).rejects.toThrow(/启动 QQ 渠道超时/);
		expect(Date.now() - started).toBeLessThan(2_000);
		// 失败后不能留着「正在运行」的错觉。
		expect(channel.running).toBe(false);
	});

	test("transport.start() 正常 resolve：照常启动", async () => {
		const channel = channelWith({});
		await channel.start();
		expect(channel.running).toBe(true);
	});

	test("平台发消息挂住：有界失败（agent_end / 命令 handler 都在这条路上）", async () => {
		const channel = channelWith({ sendText: () => NEVER }, { send: 50 });
		await channel.start();
		expect(channel.sendText(PEER, "hi")).rejects.toThrow(/发送 QQ 消息超时/);
	});

	test("连接状态来自 transport：isConnected 未实现时视为未连接", async () => {
		const off = channelWith({});
		await off.start();
		expect(off.status().connected).toBe(false);
		const on = channelWith({ isConnected: () => true });
		await on.start();
		expect(on.status().connected).toBe(true);
	});
});
