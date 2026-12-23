import { describe, expect, test } from "bun:test";
import { describePeer, PeerDirectory } from "../src/peers";
import type { InboundEvent } from "../src/types";

function inboundEvent(
	overrides: Partial<InboundEvent> = {},
): Pick<InboundEvent, "scope" | "targetId" | "messageId" | "timestamp"> {
	return { scope: "c2c", targetId: "A1B2C3", messageId: "m1", timestamp: 1_700_000_000_000, ...overrides };
}

describe("PeerDirectory", () => {
	test("入站消息登记会话：id 归一、displayName 可读、lastMsgId 供被动回复", () => {
		const peers = new PeerDirectory({ limit: 10 });
		const peer = peers.ensure(inboundEvent());
		expect(peer.id).toBe("qq-c2c-a1b2c3");
		expect(peer.displayName).toBe("QQ私聊 A1B2C3");
		expect(peer.lastMsgId).toBe("m1");
		expect(describePeer(peer)).toContain("qq-c2c-a1b2c3 私聊 · 最近活跃");
	});

	test("同一会话重复入站不重复登记，只刷新 lastSeen 与 lastMsgId", () => {
		const peers = new PeerDirectory({ limit: 10 });
		peers.ensure(inboundEvent({ messageId: "m1", timestamp: 1 }));
		peers.ensure(inboundEvent({ messageId: "m2", timestamp: 2 }));
		expect(peers.list()).toHaveLength(1);
		expect(peers.get("qq-c2c-a1b2c3")).toMatchObject({ lastMsgId: "m2", lastSeen: 2 });
	});

	test("旁听登记（passive）：不覆盖已有会话的 lastSeen/lastMsgId，新建也不写 lastMsgId", () => {
		const peers = new PeerDirectory({ limit: 10 });
		peers.ensure(inboundEvent({ messageId: "m1", timestamp: 1 }));
		peers.ensure(inboundEvent({ messageId: "m2", timestamp: 2 }), { passive: true });
		expect(peers.get("qq-c2c-a1b2c3")).toMatchObject({ lastMsgId: "m1", lastSeen: 1 });

		const group = peers.ensure(inboundEvent({ scope: "group", targetId: "G1", messageId: "g1", timestamp: 3 }), {
			passive: true,
		});
		expect(group.id).toBe("qq-group-g1");
		expect(group.lastMsgId).toBeUndefined();
		// 首次 @ 之后才拿到被动回复凭据。
		peers.ensure(inboundEvent({ scope: "group", targetId: "G1", messageId: "g2", timestamp: 4 }));
		expect(peers.get("qq-group-g1")).toMatchObject({ lastMsgId: "g2", lastSeen: 4 });
	});

	test("describePeer 显示前净化：别名里的 ESC/OSC 不进运维者终端（SEC-001）", () => {
		const peers = new PeerDirectory({ limit: 10 });
		const peer = peers.ensure(inboundEvent());
		// 别名可以由 QQ 侧 /alias、模型 qq alias 或 TUI 设置，而 /qq list 把它原样打进终端。
		peers.alias(peer.id, "\u001b]0;pwned\u0007伪造\u001b[2J行");
		const line = describePeer(peers.get(peer.id)!);
		expect(line.includes("\u001b")).toBe(false);
		expect(line.includes("\u0007")).toBe(false);
		// OSC/CSI 的载荷整段丢掉（"0;pwned" 是标题，不是正文），裸控制字符也丢。
		expect(line).toContain("qq-c2c-a1b2c3 私聊（伪造行）");
		// 原始别名仍留在 peer 记录里：净化只发生在显示口径，落盘数据不变。
		expect(peers.get(peer.id)?.alias).toBe("\u001b]0;pwned\u0007伪造\u001b[2J行");
	});

	test("resolve 支持 id / 原始 openid / 别名 / 显示名，且大小写不敏感", () => {
		const peers = new PeerDirectory({ limit: 10 });
		peers.ensure(inboundEvent({ targetId: "A1B2C3" }));
		peers.alias("qq-c2c-a1b2c3", "老王");
		expect(peers.resolve("QQ-C2C-A1B2C3")?.targetId).toBe("A1B2C3");
		expect(peers.resolve("a1b2c3")?.id).toBe("qq-c2c-a1b2c3");
		expect(peers.resolve("老王")?.id).toBe("qq-c2c-a1b2c3");
		expect(peers.resolve("QQ私聊 A1B2C3")?.id).toBe("qq-c2c-a1b2c3");
		expect(peers.resolve("nobody")).toBeUndefined();
		expect(peers.resolve("  ")).toBeUndefined();
	});

	test("超出上限按最近活跃淘汰", () => {
		const peers = new PeerDirectory({ limit: 2 });
		peers.ensure(inboundEvent({ targetId: "A", timestamp: 1 }));
		peers.ensure(inboundEvent({ targetId: "B", timestamp: 2 }));
		peers.ensure(inboundEvent({ targetId: "C", timestamp: 3 }));
		expect(peers.list().map(peer => peer.targetId)).toEqual(["C", "B"]);
		expect(peers.get("qq-c2c-a")).toBeUndefined();
	});

	test("eviction 不给自己抹掉：刚入站的会话不会被淘汰", () => {
		const peers = new PeerDirectory({ limit: 1 });
		peers.ensure(inboundEvent({ targetId: "OLD", timestamp: 1 }));
		const fresh = peers.ensure(inboundEvent({ targetId: "NEW", timestamp: 9 }));
		expect(peers.get(fresh.id)?.targetId).toBe("NEW");
	});

	test("serialize/restore 往返保住 id、别名与 lastMsgId；被篡改的条目丢弃", () => {
		const source = new PeerDirectory({ limit: 10 });
		source.ensure(inboundEvent({ targetId: "A1B2C3", messageId: "m7" }));
		source.alias("qq-c2c-a1b2c3", "老王");
		const snapshot = source.serialize();

		const target = new PeerDirectory({ limit: 10 });
		expect(target.restore(snapshot)).toBe(1);
		expect(target.get("qq-c2c-a1b2c3")).toMatchObject({ alias: "老王", lastMsgId: "m7" });

		// id 与 targetId 不自洽 → 丢弃，避免回消息打到错的会话。
		const tampered = { version: 1, peers: [{ ...snapshot.peers[0], id: "qq-c2c-other" }] };
		expect(new PeerDirectory({ limit: 10 }).restore(tampered)).toBe(0);
		expect(new PeerDirectory({ limit: 10 }).restore({ version: 1, peers: "nope" })).toBe(0);
		expect(new PeerDirectory({ limit: 10 }).restore(undefined)).toBe(0);
	});

	test("forget 之后可以重新登记", () => {
		const peers = new PeerDirectory({ limit: 10 });
		peers.ensure(inboundEvent());
		expect(peers.forget("qq-c2c-a1b2c3")).toBe(true);
		expect(peers.forget("qq-c2c-a1b2c3")).toBe(false);
		expect(peers.list()).toHaveLength(0);
		peers.ensure(inboundEvent());
		expect(peers.list()).toHaveLength(1);
	});

	test("clear 不触发落盘回调：shutdown 用法是先快照再清空", () => {
		let changes = 0;
		const peers = new PeerDirectory({
			limit: 10,
			onChange: () => {
				changes += 1;
			},
		});
		peers.ensure(inboundEvent({ targetId: "A" }));
		peers.ensure(inboundEvent({ targetId: "B" }));
		const snapshot = peers.serialize();
		const changesBeforeClear = changes;
		peers.clear();
		expect(peers.list()).toHaveLength(0);
		expect(changes).toBe(changesBeforeClear);
		expect(snapshot.peers.map(peer => peer.targetId).sort()).toEqual(["A", "B"]);
	});

	test("onChange 覆盖登记/别名/活跃刷新/移除", () => {
		let changes = 0;
		const peers = new PeerDirectory({
			limit: 10,
			onChange: () => {
				changes += 1;
			},
		});
		peers.ensure(inboundEvent());
		expect(changes).toBe(1);
		peers.alias("qq-c2c-a1b2c3", "老王");
		expect(changes).toBe(2);
		peers.touch("qq-c2c-a1b2c3", "m2");
		expect(changes).toBe(3);
		peers.touch("qq-c2c-missing");
		expect(changes).toBe(3);
		peers.alias("qq-c2c-missing", "无");
		expect(changes).toBe(3);
		peers.forget("qq-c2c-a1b2c3");
		expect(changes).toBe(4);
		// 恢复快照不该被当成「变化」：restore 的调用方自己负责刷新状态。
		peers.restore({ version: 1, peers: [{ id: "qq-c2c-a1b2c3", scope: "c2c", targetId: "A1B2C3", lastSeen: 5 }] });
		expect(changes).toBe(4);
	});
});
