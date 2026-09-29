import { describe, expect, test } from "bun:test";
import { PeerDirectory, type PeerRegistry } from "../src/peers";
import type { InboundEvent } from "../src/types";

interface FakeRef {
	id: string;
	displayName?: string;
	status?: string;
	session?: unknown;
}

function createFakeRegistry() {
	const refs = new Map<string, FakeRef>();
	const registry: PeerRegistry = {
		get: id => refs.get(id),
		register: input => {
			const ref: FakeRef = { id: input.id, displayName: input.displayName, status: input.status, session: input.session };
			refs.set(input.id, ref);
			return ref;
		},
		unregister: id => refs.delete(id),
	};
	return { registry, refs };
}

function inboundEvent(overrides: Partial<InboundEvent> = {}): Pick<InboundEvent, "scope" | "targetId" | "messageId" | "timestamp"> {
	return { scope: "c2c", targetId: "A1B2C3", messageId: "m1", timestamp: 1_700_000_000_000, ...overrides };
}

/** 取出注册进去的 peer 替身，模拟宿主 IrcBus 调 deliverIrcMessage。 */
async function deliverTo(ref: FakeRef | undefined, body: string): Promise<string> {
	const session = ref?.session;
	if (!session || typeof session !== "object" || !("deliverIrcMessage" in session)) throw new Error("no adapter");
	const deliver = session.deliverIrcMessage;
	if (typeof deliver !== "function") throw new Error("no deliverIrcMessage");
	const bound = deliver.bind(session);
	return String(await bound({ from: "Main", to: ref?.id ?? "?", body }));
}

describe("PeerDirectory", () => {
	test("入站消息注册 idle 的 sub peer，并把出站正文交给 send", async () => {
		const { registry, refs } = createFakeRegistry();
		const sent: { id: string; text: string }[] = [];
		const peers = new PeerDirectory({
			registry,
			mainAgentId: "Main",
			send: async (peer, text) => {
				sent.push({ id: peer.id, text });
			},
			limit: 10,
		});

		const peer = peers.ensure(inboundEvent());
		expect(peer.id).toBe("qq-c2c-a1b2c3");
		const ref = refs.get(peer.id);
		expect(ref?.status).toBe("idle");
		expect(ref?.displayName).toBe("QQ私聊 A1B2C3");

		expect(await deliverTo(ref, "pong")).toBe("injected");
		expect(sent).toEqual([{ id: "qq-c2c-a1b2c3", text: "pong" }]);
	});

	test("同一会话重复入站不重复注册，只刷新 lastMsgId", () => {
		const { registry, refs } = createFakeRegistry();
		const peers = new PeerDirectory({ registry, mainAgentId: "Main", send: async () => {}, limit: 10 });
		peers.ensure(inboundEvent({ messageId: "m1", timestamp: 1 }));
		peers.ensure(inboundEvent({ messageId: "m2", timestamp: 2 }));
		expect(refs.size).toBe(1);
		expect(peers.get("qq-c2c-a1b2c3")?.lastMsgId).toBe("m2");
	});

	test("resolve 支持 id / 原始 openid / 别名，且大小写不敏感", () => {
		const { registry } = createFakeRegistry();
		const peers = new PeerDirectory({ registry, mainAgentId: "Main", send: async () => {}, limit: 10 });
		peers.ensure(inboundEvent({ targetId: "A1B2C3" }));
		peers.alias("qq-c2c-a1b2c3", "老王");
		expect(peers.resolve("QQ-C2C-A1B2C3")?.targetId).toBe("A1B2C3");
		expect(peers.resolve("a1b2c3")?.id).toBe("qq-c2c-a1b2c3");
		expect(peers.resolve("老王")?.id).toBe("qq-c2c-a1b2c3");
		expect(peers.resolve("nobody")).toBeUndefined();
	});

	test("超出上限按最近活跃淘汰并从 registry 注销", () => {
		const { registry, refs } = createFakeRegistry();
		const peers = new PeerDirectory({ registry, mainAgentId: "Main", send: async () => {}, limit: 2 });
		peers.ensure(inboundEvent({ targetId: "A", timestamp: 1 }));
		peers.ensure(inboundEvent({ targetId: "B", timestamp: 2 }));
		peers.ensure(inboundEvent({ targetId: "C", timestamp: 3 }));
		expect(peers.list().map(peer => peer.targetId)).toEqual(["C", "B"]);
		expect(refs.has("qq-c2c-a")).toBe(false);
		expect(refs.size).toBe(2);
	});

	test("serialize/restore 往返保住 id、别名；被篡改的条目丢弃", () => {
		const first = createFakeRegistry();
		const source = new PeerDirectory({ registry: first.registry, mainAgentId: "Main", send: async () => {}, limit: 10 });
		source.ensure(inboundEvent({ targetId: "A1B2C3" }));
		source.alias("qq-c2c-a1b2c3", "老王");
		const snapshot = source.serialize();

		const second = createFakeRegistry();
		const target = new PeerDirectory({ registry: second.registry, mainAgentId: "Main", send: async () => {}, limit: 10 });
		expect(target.restore(snapshot)).toBe(1);
		expect(target.get("qq-c2c-a1b2c3")?.alias).toBe("老王");

		// id 与 targetId 不自洽 → 丢弃，避免回消息打到错的会话。
		const tampered = { version: 1, peers: [{ ...snapshot.peers[0], id: "qq-c2c-other" }] };
		const third = createFakeRegistry();
		const other = new PeerDirectory({ registry: third.registry, mainAgentId: "Main", send: async () => {}, limit: 10 });
		expect(other.restore(tampered)).toBe(0);
	});

	test("forget 注销并允许重新注册", () => {
		const { registry, refs } = createFakeRegistry();
		const peers = new PeerDirectory({ registry, mainAgentId: "Main", send: async () => {}, limit: 10 });
		peers.ensure(inboundEvent());
		expect(peers.forget("qq-c2c-a1b2c3")).toBe(true);
		expect(refs.size).toBe(0);
		peers.ensure(inboundEvent());
		expect(refs.size).toBe(1);
	});

	test("clear 注销 registry 里的全部 peer，且不触发落盘回调", () => {
		const { registry, refs } = createFakeRegistry();
		let changes = 0;
		const peers = new PeerDirectory({
			registry,
			mainAgentId: "Main",
			send: async () => {},
			limit: 10,
			onChange: () => {
				changes += 1;
			},
		});
		peers.ensure(inboundEvent({ targetId: "A" }));
		peers.ensure(inboundEvent({ targetId: "B" }));
		// shutdown 用法：先取快照，再注销——否则最后一次落盘会写成空表。
		const snapshot = peers.serialize();
		const changesBeforeClear = changes;
		peers.clear();
		expect(refs.size).toBe(0);
		expect(changes).toBe(changesBeforeClear);
		expect(snapshot.peers.map(peer => peer.targetId).sort()).toEqual(["A", "B"]);
	});

	test("替身对 Hub 的聚焦路径明确拒绝（不是可查看的 omp 会话）", () => {
		// 回归：Agent Hub 点 peer 曾崩在 `viewSession.agent.getPendingToolResults`。
		// 聚焦路径先走 resetTranscriptAnchors → viewSession.agent.*，再走 target.subscribe，
		// 所以两处都要给出可读错误（方法名因 omp 版本而异，两个都留着）。
		const { registry, refs } = createFakeRegistry();
		const peers = new PeerDirectory({ registry, mainAgentId: "Main", send: async () => {}, limit: 10 });
		const record = peers.ensure(inboundEvent({ targetId: "A1B2C3" }));
		const session = refs.get(record.id)?.session as {
			subscribe(): unknown;
			agent: Record<string, () => unknown>;
		};
		expect(() => session.subscribe()).toThrow(/外部渠道端点/);
		expect(() => session.agent.getPendingToolResults?.()).toThrow(/外部渠道端点/);
		expect(() => session.agent.n?.()).toThrow(/外部渠道端点/);
	});
});
