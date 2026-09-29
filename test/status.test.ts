import { describe, expect, test } from "bun:test";
import { qqStatusText, type QqStatusInput } from "../src/status";

const base: QqStatusInput = {
	configured: true,
	transport: "sdk",
	started: false,
	ready: false,
	failed: false,
	owned: false,
	peers: 0,
};

describe("qqStatusText", () => {
	test("sdk 无凭据：未配置（本机没有凭据时也要能一眼看出）", () => {
		expect(qqStatusText({ ...base, configured: false })).toBe("QQ ⨯ 未配置");
	});

	test("mock 不需要凭据，连上即为已连接并带会话数", () => {
		expect(qqStatusText({ ...base, configured: false, transport: "mock", started: true, ready: true, peers: 2 })).toBe(
			"QQ ● 已连接（2 会话）",
		);
	});

	test("已启动但网关还没 ready：连接中（不能谎报已连接）", () => {
		expect(qqStatusText({ ...base, started: true })).toBe("QQ ◌ 连接中…");
	});

	test("启动/连接失败：提示怎么重试（优先于其它状态）", () => {
		expect(qqStatusText({ ...base, failed: true })).toBe("QQ ⚠ 连接失败（/qq connect 重试）");
	});

	test("自己持有锁但没起来：已接管未运行", () => {
		expect(qqStatusText({ ...base, owned: true })).toBe("QQ ○ 已接管未运行");
	});

	test("别的进程持有：显示占用者 pid", () => {
		expect(qqStatusText({ ...base, holderPid: 4242 })).toBe("QQ ○ 其它进程持有（pid 4242）");
	});

	test("既不持有也不连接：未连接并提示怎么接手", () => {
		expect(qqStatusText(base)).toBe("QQ ○ 未连接（/qq connect）");
	});

	test("已连接优先于持有者信息（自己连着时不该显示别人占用）", () => {
		expect(qqStatusText({ ...base, started: true, ready: true, owned: true, holderPid: 1, peers: 1 })).toBe(
			"QQ ● 已连接（1 会话）",
		);
	});
});
