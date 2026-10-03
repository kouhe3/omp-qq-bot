import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";

/** 不存在的配置目录：只走默认值。 */
const EMPTY = path.join(tmpdir(), "qqbot-config-test-nonexistent");

describe("loadConfig: stateDir", () => {
	test("默认落在 agentDir（不配也可）", () => {
		expect(loadConfig(EMPTY, { env: {} }).config.stateDir).toBe(EMPTY);
	});

	test("QQBOT_STATE_DIR 覆盖：跑第二份互不干扰的实例", () => {
		const notes: string[] = [];
		const { config } = loadConfig(EMPTY, { env: { QQBOT_STATE_DIR: "<state>" }, notes });
		expect(config.stateDir).toBe("<state>");
		expect(notes).toContain("env QQBOT_STATE_DIR 生效");
	});
});

describe("loadConfig: configPath", () => {
	test("默认读 agentDir/qqbot.json", () => {
		expect(loadConfig(EMPTY, { env: {} }).config.configPath).toBe(path.join(EMPTY, "qqbot.json"));
	});

	test("QQBOT_CONFIG_PATH 覆盖：指到别处（或指向不存在的路径＝全默认）", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "qqbot-config-"));
		writeFileSync(path.join(dir, "other.json"), JSON.stringify({ appId: "1", appSecret: "s" }));
		// agentDir 里放一份会让断言失败的配置：必须被 env 指走的那份取代。
		writeFileSync(path.join(dir, "qqbot.json"), JSON.stringify({ appId: "should-not-be-read" }));
		const { config } = loadConfig(dir, { env: { QQBOT_CONFIG_PATH: path.join(dir, "other.json") } });
		expect(config.configPath).toBe(path.join(dir, "other.json"));
		expect(config.appId).toBe("1");
		expect(config.configured).toBe(true);
		expect(loadConfig(dir, { env: { QQBOT_CONFIG_PATH: path.join(dir, "missing.json") } }).config.configured).toBe(
			false,
		);
	});
});

describe("loadConfig: 文件 + env 优先级", () => {
	test("配置文件缺省不报错，凭据缺失时 configured=false", () => {
		const { config, notes } = loadConfig(EMPTY, { env: {} });
		expect(config.configured).toBe(false);
		expect(config.transport).toBe("websocket");
		expect(notes.some(note => note.includes("未配置凭据"))).toBe(true);
	});

	test("文件里的值生效（用户实际要写的那份 JSON）", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "qqbot-config-"));
		writeFileSync(
			path.join(dir, "qqbot.json"),
			JSON.stringify({
				appId: "1024",
				appSecret: "s3cret",
				transport: "mock",
				mockDir: "C:/tmp/mock",
				groups: ["g1"],
				commands: { panel: true, inGroups: false },
			}),
		);
		const { config, notes } = loadConfig(dir, { env: {} });
		expect(config.configured).toBe(true);
		expect(config.transport).toBe("mock");
		expect(config.mockDir).toBe("C:/tmp/mock");
		expect(config.groups).toEqual(["g1"]);
		expect(config.commands.panel).toBe(true);
		expect(notes[0]).toBe(`配置文件：${path.join(dir, "qqbot.json")}`);
	});

	test("env 覆盖文件：改了 env 一定生效（源码里报「生效」）", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "qqbot-config-"));
		writeFileSync(path.join(dir, "qqbot.json"), JSON.stringify({ transport: "websocket", groups: "*" }));
		const notes: string[] = [];
		const { config } = loadConfig(dir, { env: { QQBOT_TRANSPORT: "mock", QQBOT_GROUPS: "g9,g8" }, notes });
		expect(config.transport).toBe("mock");
		expect(config.groups).toEqual(["g9", "g8"]);
		expect(notes).toContain("env QQBOT_TRANSPORT 生效");
		expect(notes).toContain("env QQBOT_GROUPS 生效");
	});
});
