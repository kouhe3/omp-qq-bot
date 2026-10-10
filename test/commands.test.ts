import { describe, expect, test } from "bun:test";
import { parseSlash, SlashRouter, type SlashDeps } from "../src/commands";
import type { QqBotConfig } from "../src/config";
import type { PeerDirectory, PeerRecord } from "../src/peers";
import { silentLogger } from "../src/log";
import type { InboundEvent } from "../src/types";

function config(overrides: Partial<QqBotConfig["commands"]> = {}): QqBotConfig {
	return {
		markdown: false,
		transport: "mock",
		stateDir: "<test>",
		groups: "*",
		requireMention: true,
		groupHistory: 5,
		peerLimit: 200,
		commands: { enabled: true, inGroups: false, allowFrom: [], forward: [], panel: false, ...overrides },
		replyFallback: "remind",
		configPath: "<test>/qqbot.json",
		configured: true,
	};
}

const PEER: PeerRecord = {
	id: "qq-c2c-a1b2c3",
	scope: "c2c",
	targetId: "A1B2C3",
	displayName: "QQ私聊 A1B2C3",
	lastSeen: 0,
};

function event(overrides: Partial<InboundEvent> = {}): InboundEvent {
	return {
		scope: "c2c",
		targetId: "A1B2C3",
		senderId: "A1B2C3",
		content: "/help",
		messageId: "m1",
		timestamp: Date.now(),
		...overrides,
	};
}

/** 只实现 router 真正调用到的面。 */
function makeRouter(
	options: {
		commands?: Partial<QqBotConfig["commands"]>;
		muted?: Set<string>;
		busy?: boolean;
		forwardable?: string[];
	} = {},
) {
	const replies: string[] = [];
	const forwarded: string[] = [];
	const muted = options.muted ?? new Set<string>();
	let aborted = 0;
	let compacted = 0;
	let usage: { tokens: number; contextWindow: number; percent: number } | undefined = {
		tokens: 120_000,
		contextWindow: 400_000,
		percent: 30,
	};
	const peers = {
		list: () => [PEER],
		resolve: (reference: string) => (reference.toLowerCase() === PEER.id ? PEER : undefined),
		alias: () => true,
	} as unknown as PeerDirectory;
	const deps: SlashDeps = {
		config: config(options.commands),
		peers,
		logger: silentLogger,
		status: () => ({ running: true, connected: true, transport: "mock", configured: true, appId: "123", peers: 1 }),
		abort: () => {
			aborted += 1;
		},
		isBusy: () => options.busy ?? false,
		isMuted: peerId => muted.has(peerId),
		setMuted: (peerId, value) => {
			if (value) muted.add(peerId);
			else muted.delete(peerId);
		},
		forwardCommand: async text => {
			const name = parseSlash(text)?.name ?? "";
			if (!(options.forwardable ?? []).includes(name)) return false;
			forwarded.push(text);
			return true;
		},
		compact: async () => {
			compacted += 1;
			usage = { tokens: 10_000, contextWindow: 400_000, percent: 3 };
		},
		contextUsage: () => usage,
	};
	const router = new SlashRouter(deps);
	return {
		router,
		replies,
		forwarded,
		muted,
		aborted: () => aborted,
		compacted: () => compacted,
		setUsage: (next: typeof usage) => {
			usage = next;
		},
		reply: async (text: string) => {
			replies.push(text);
		},
	};
}

describe("parseSlash", () => {
	test("解析命令名、参数与 ? 用法查询", () => {
		expect(parseSlash(" /Alias  qq-c2c-x  老王 ")).toEqual({
			name: "alias",
			args: ["qq-c2c-x", "老王"],
			raw: "qq-c2c-x  老王",
			usageQuery: false,
		});
		expect(parseSlash("/status?")).toEqual({ name: "status", args: [], raw: "", usageQuery: true });
	});

	test("非斜杠与空命令返回 undefined", () => {
		expect(parseSlash("hello")).toBeUndefined();
		expect(parseSlash("/")).toBeUndefined();
		expect(parseSlash("/?")).toBeUndefined();
	});
});

describe("SlashRouter", () => {
	test("/help 列出渠道命令", async () => {
		const h = makeRouter();
		expect(await h.router.handle(event(), PEER, h.reply)).toBe("handled");
		expect(h.replies[0]).toContain("可用命令");
		expect(h.replies[0]).toContain("/quiet");
		// /compact 与 /usage 是原生代理（列出来）；宿主其余命令不暴露。
		expect(h.replies[0]).toContain("/compact");
		expect(h.replies[0]).not.toContain("/marketplace");
		expect(h.replies[0]).not.toContain("skill:");
	});

	test("/status? 只回用法，不执行", async () => {
		const h = makeRouter();
		await h.router.handle(event({ content: "/status?" }), PEER, h.reply);
		expect(h.replies[0]).toContain("/status — 渠道状态");
	});

	test("/stop 在没有任务时不中断", async () => {
		const h = makeRouter({ busy: false });
		await h.router.handle(event({ content: "/stop" }), PEER, h.reply);
		expect(h.replies[0]).toBe("当前没有在跑的任务");
		expect(h.aborted()).toBe(0);
	});

	test("/stop 在跑动时请求中断", async () => {
		const h = makeRouter({ busy: true });
		await h.router.handle(event({ content: "/stop" }), PEER, h.reply);
		expect(h.aborted()).toBe(1);
		expect(h.replies[0]).toContain("已请求中断");
	});

	test("/quiet 切换静音状态", async () => {
		const h = makeRouter();
		await h.router.handle(event({ content: "/quiet" }), PEER, h.reply);
		expect(h.replies[0]).toContain("当前：接收");
		await h.router.handle(event({ content: "/quiet on" }), PEER, h.reply);
		expect(h.muted.has(PEER.id)).toBe(true);
		await h.router.handle(event({ content: "/quiet off" }), PEER, h.reply);
		expect(h.muted.has(PEER.id)).toBe(false);
	});

	test("列会话的命令名与 TUI /qq list、工具 qq list 同名（一个能力一个名字）", () => {
		const h = makeRouter();
		expect(h.router.commandNames).toContain("list");
		expect(h.router.commandNames).not.toContain("peers");
	});

	test("未认识的 /xxx 交给模型（ignored），静默吞掉更危险", async () => {
		const h = makeRouter();
		expect(await h.router.handle(event({ content: "/model gpt" }), PEER, h.reply)).toBe("ignored");
		expect(h.replies).toHaveLength(0);
	});

	test("转发白名单命中时交给宿主，未命中时明确回绝", async () => {
		const hit = makeRouter({ commands: { forward: ["tan"] }, forwardable: ["tan"] });
		expect(await hit.router.handle(event({ content: "/tan 帮我看看" }), PEER, hit.reply)).toBe("forwarded");
		expect(hit.forwarded).toEqual(["/tan 帮我看看"]);

		const miss = makeRouter({ commands: { forward: ["tan"] } });
		expect(await miss.router.handle(event({ content: "/tan 帮我看看" }), PEER, miss.reply)).toBe("handled");
		expect(miss.replies[0]).toContain("宿主没有这个命令");
	});

	test("渠道保留名 qq 不生效于转发白名单：外部渠道不得触达渠道管理面", async () => {
		const h = makeRouter({ commands: { forward: ["qq"] }, forwardable: ["qq"] });
		// 配置里写了也无所谓：按普通消息处理（ignored），转发面一次都没被调用、也没有回执。
		expect(await h.router.handle(event({ content: "/qq disconnect" }), PEER, h.reply)).toBe("ignored");
		expect(h.forwarded).toEqual([]);
		expect(h.replies).toHaveLength(0);
	});

	test("群聊默认禁用命令；打开 inGroups 后可用", async () => {
		const group = event({ scope: "group", targetId: "G1", senderId: "M1", content: "/help", mentioned: true });
		const off = makeRouter();
		expect(await off.router.handle(group, PEER, off.reply)).toBe("ignored");
		const on = makeRouter({ commands: { inGroups: true } });
		expect(await on.router.handle(group, PEER, on.reply)).toBe("handled");
	});

	test("allowFrom 非空时只放行列出的 openid", async () => {
		const restricted = makeRouter({ commands: { allowFrom: ["other-openid"] } });
		expect(await restricted.router.handle(event(), PEER, restricted.reply)).toBe("ignored");
		const allowed = makeRouter({ commands: { allowFrom: ["a1b2c3"] } });
		expect(await allowed.router.handle(event(), PEER, allowed.reply)).toBe("handled");
	});

	test("commands.enabled=false 时全部当普通消息", async () => {
		const disabled = makeRouter({ commands: { enabled: false } });
		expect(await disabled.router.handle(event(), PEER, disabled.reply)).toBe("ignored");
	});

	test("/usage 报告上下文占用（内建命令的原生代理）", async () => {
		const h = makeRouter();
		expect(await h.router.handle(event({ content: "/usage" }), PEER, h.reply)).toBe("handled");
		expect(h.replies[0]).toBe("上下文 120k / 400k（30%）；剩余 280k");

		h.setUsage(undefined);
		await h.router.handle(event({ content: "/usage" }), PEER, h.reply);
		expect(h.replies[1]).toBe("宿主未提供上下文用量");
	});

	test("/compact 触发宿主压缩并回报压缩后的占用", async () => {
		const h = makeRouter();
		expect(await h.router.handle(event({ content: "/compact" }), PEER, h.reply)).toBe("handled");
		expect(h.compacted()).toBe(1);
		expect(h.replies[0]).toBe("已请求压缩；当前上下文 3%");
	});

	test("handler 抛错时回一条可读消息，不中断入站处理", async () => {
		const h = makeRouter();
		const failing = {
			list: () => {
				throw new Error("peers 坏了");
			},
			resolve: () => undefined,
			alias: () => false,
		} as unknown as PeerDirectory;
		const router = new SlashRouter({
			config: config(),
			peers: failing,
			logger: silentLogger,
			status: () => ({ running: true, connected: true, transport: "mock", configured: true, peers: 0 }),
			abort: () => {},
			isBusy: () => false,
			isMuted: () => false,
			setMuted: () => {},
			forwardCommand: async () => false,
			compact: async () => {},
			contextUsage: () => undefined,
		});
		expect(await router.handle(event({ content: "/list" }), PEER, h.reply)).toBe("handled");
		expect(h.replies[0]).toContain("执行失败");
	});
});
