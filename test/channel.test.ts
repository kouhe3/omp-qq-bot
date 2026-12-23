/**
 * 渠道层出网预算：**transport.start() 永不 resolve 也不能把调用方挂死**。
 *
 * 这是线上事故的回归测试：SDK 的 `QQBot.start()` 契约是「在 stop 前一直挂着」，
 * 直接 await 它会让扩展的 session_start / 命令 handler 撞宿主 30s 硬超时
 * （`handler timed out after 30000ms`）。渠道层现在给每类出网调用都套了上限。
 */
import { describe, expect, test } from "bun:test";
import type { InboundDelivery } from "../src/bridge";
import { QqChannel } from "../src/channel";
import type { QqBotConfig } from "../src/config";
import { silentLogger } from "../src/log";
import { encodePeerId } from "../src/peer-id";
import type { PeerDirectory, PeerRecord } from "../src/peers";
import type { InboundEvent, MediaSource, OutboundTarget, QqTransport } from "../src/types";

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
		deliver: () => {},
		logger: silentLogger,
		timeouts,
	});
}

describe("QqChannel 出网预算", () => {
	test("transport.start() 永不 resolve：有界失败，而不是挂死", async () => {
		const channel = channelWith({ start: () => NEVER }, { start: 50 });
		const started = Date.now();
		await expect(channel.start()).rejects.toThrow(/启动 QQ 渠道超时/);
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
		await expect(channel.sendText(PEER, "hi")).rejects.toThrow(/发送 QQ 消息超时/);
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

describe("QqChannel 入站", () => {
	const event: InboundEvent = {
		scope: "c2c",
		targetId: "ABC",
		senderId: "ABC",
		content: "ping",
		messageId: "m1",
		timestamp: 5,
	};

	function inboundChannel(options: {
		intercept?: (event: InboundEvent, peer: PeerRecord) => Promise<boolean>;
		config?: Partial<QqBotConfig>;
	}) {
		const deliveries: InboundDelivery[] = [];
		const typing: OutboundTarget[] = [];
		const transcripts: { peerId: string; text: string; senderName?: string }[] = [];
		const ensureCalls: { event: InboundEvent; options?: { passive?: boolean } }[] = [];
		const directory = {
			ensure: (event: InboundEvent, ensureOptions?: { passive?: boolean }) => {
				ensureCalls.push({ event, ...(ensureOptions ? { options: ensureOptions } : {}) });
				return {
					id: encodePeerId(event.scope, event.targetId),
					scope: event.scope,
					targetId: event.targetId,
					displayName: event.targetId,
					lastSeen: 0,
				} satisfies PeerRecord;
			},
			resolve: () => PEER,
			list: () => [PEER],
			touch: () => {},
			alias: () => true,
			serialize: () => ({ version: 1, peers: [PEER] }),
		} as unknown as PeerDirectory;
		const channel = new QqChannel({
			config: { ...config(), ...options.config },
			transport: {
				kind: "mock",
				start: async () => {},
				stop: async () => {},
				sendText: async () => {},
				sendMedia: async () => {},
				sendTyping: async target => {
					typing.push(target);
				},
			},
			peers: directory,
			deliver: delivery => {
				deliveries.push(delivery);
			},
			logger: silentLogger,
			transcript: {
				record: (peerId, entry) =>
					transcripts.push({ peerId, text: entry.text, ...(entry.senderName ? { senderName: entry.senderName } : {}) }),
			},
			...(options.intercept ? { intercept: options.intercept } : {}),
		});
		return { channel, deliveries, typing, transcripts, ensureCalls };
	}

	test("入站：渲染正文（含回复指引与 peer id）后交给注入面，私聊还开输入态", async () => {
		const { channel, deliveries, typing } = inboundChannel({});
		expect(await channel.handleInbound(event)).toBe("delivered");
		expect(deliveries).toEqual([
			{
				messageId: "m1",
				from: "qq-c2c-abc",
				body: '[私聊 ABC] ping\n\n回复：qq 工具 {"action":"send","peer":"qq-c2c-abc","text":"<正文>"}',
				ts: 5,
			},
		]);
		expect(typing).toEqual([{ scope: "c2c", targetId: "ABC", msgId: "m1" }]);
	});

	test("命令被就地消费：不注入模型，但转录仍留原文", async () => {
		const { channel, deliveries, transcripts } = inboundChannel({ intercept: async () => true });
		expect(await channel.handleInbound(event)).toBe("handled");
		expect(deliveries).toHaveLength(0);
		expect(transcripts).toEqual([{ peerId: "qq-c2c-abc", text: "ping" }]);
	});

	test("空正文不入库：准入策略挡在更前面", async () => {
		const { channel, deliveries, transcripts } = inboundChannel({});
		expect(await channel.handleInbound({ ...event, content: "  " })).toBe("skipped");
		expect(deliveries).toHaveLength(0);
		expect(transcripts).toHaveLength(0);
	});

	test("平台重推同一条消息：只投递一次，重复的连转录都不记", async () => {
		const { channel, deliveries, transcripts } = inboundChannel({});
		expect(await channel.handleInbound(event)).toBe("delivered");
		expect(await channel.handleInbound({ ...event })).toBe("duplicate");
		expect(deliveries).toHaveLength(1);
		expect(transcripts).toHaveLength(1);
	});

	test("重投换了新 messageId（同发送者/同秒/同正文）：仍按重复丢掉", async () => {
		const { channel, deliveries } = inboundChannel({});
		expect(await channel.handleInbound(event)).toBe("delivered");
		expect(await channel.handleInbound({ ...event, messageId: "m1-resend" })).toBe("duplicate");
		expect(deliveries).toHaveLength(1);
	});

	test("同一句正文但时间戳不同：是两条真消息，都投递", async () => {
		const { channel, deliveries } = inboundChannel({});
		expect(await channel.handleInbound(event)).toBe("delivered");
		expect(await channel.handleInbound({ ...event, messageId: "m2", timestamp: event.timestamp + 1 })).toBe("delivered");
		expect(deliveries).toHaveLength(2);
	});

	test("群聊未 @ 的群文件：只旁听写转录（含下载 URL），不投递、不走命令拦截", async () => {
		let intercepted = 0;
		const { channel, deliveries, typing, transcripts, ensureCalls } = inboundChannel({
			intercept: async () => {
				intercepted += 1;
				return true;
			},
		});
		const file: InboundEvent = {
			scope: "group",
			targetId: "G1",
			senderId: "M1",
			senderName: "老王",
			content: "",
			messageId: "g1",
			timestamp: 10,
			mentioned: false,
			attachments: [
				{ contentType: "file", filename: "报告.pdf", url: "https://multimedia.nt.qq.com.cn/download?fileid=x&rkey=y" },
			],
		};
		expect(await channel.handleInbound(file)).toBe("observed");
		expect(deliveries).toHaveLength(0);
		expect(typing).toHaveLength(0);
		expect(intercepted).toBe(0);
		expect(transcripts).toEqual([
			{
				peerId: "qq-group-g1",
				text: "[文件 报告.pdf]\nhttps://multimedia.nt.qq.com.cn/download?fileid=x&rkey=y",
				senderName: "老王",
			},
		]);
		expect(ensureCalls[0]?.options).toEqual({ passive: true });

		// 平台重推同一条旁听消息：不重复记转录。
		expect(await channel.handleInbound({ ...file })).toBe("duplicate");
		expect(transcripts).toHaveLength(1);
	});

	test("群聊未 @ 旁听 + 随后 @：只有 @ 的那条投递进会话", async () => {
		const { channel, deliveries, transcripts, ensureCalls } = inboundChannel({});
		const file: InboundEvent = {
			scope: "group",
			targetId: "G1",
			senderId: "M1",
			content: "",
			messageId: "g1",
			timestamp: 10,
			mentioned: false,
			attachments: [{ contentType: "file", filename: "报告.pdf", url: "https://example/报告.pdf" }],
		};
		expect(await channel.handleInbound(file)).toBe("observed");
		const mention: InboundEvent = {
			scope: "group",
			targetId: "G1",
			senderId: "M2",
			senderName: "小李",
			content: "看下刚才的文件",
			messageId: "g2",
			timestamp: 11,
			mentioned: true,
		};
		expect(await channel.handleInbound(mention)).toBe("delivered");
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.from).toBe("qq-group-g1");
		expect(deliveries[0]?.body).toContain("成员 小李");
		expect(transcripts.map(entry => entry.text)).toEqual([
			"[文件 报告.pdf]\nhttps://example/报告.pdf",
			"看下刚才的文件",
		]);
		expect(ensureCalls.map(call => call.options)).toEqual([{ passive: true }, { passive: false }]);
	});

	test("群聊 requireMention=false：未 @ 消息也照常投递", async () => {
		const { channel, deliveries } = inboundChannel({ config: { requireMention: false } });
		const event: InboundEvent = {
			scope: "group",
			targetId: "G1",
			senderId: "M1",
			content: "随便聊聊",
			messageId: "g1",
			timestamp: 10,
			mentioned: false,
		};
		expect(await channel.handleInbound(event)).toBe("delivered");
		expect(deliveries).toHaveLength(1);
	});

	test("群白名单外不旁听：跳过且不登记会话、不写转录", async () => {
		const { channel, deliveries, transcripts, ensureCalls } = inboundChannel({ config: { groups: ["GALLOWED"] } });
		const event: InboundEvent = {
			scope: "group",
			targetId: "Gother",
			senderId: "M1",
			content: "不该被记录",
			messageId: "g1",
			timestamp: 10,
			mentioned: false,
		};
		expect(await channel.handleInbound(event)).toBe("skipped");
		expect(deliveries).toHaveLength(0);
		expect(transcripts).toHaveLength(0);
		expect(ensureCalls).toHaveLength(0);
	});
});
