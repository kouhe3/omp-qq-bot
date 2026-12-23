import { describe, expect, test } from "bun:test";
import { formatInboundBody, formatInboundTranscriptText } from "../src/inbound-text";
import { decodePeerId, encodePeerId, sanitizeIdPart } from "../src/peer-id";
import type { InboundEvent } from "../src/types";

function event(overrides: Partial<InboundEvent> = {}): InboundEvent {
	return {
		scope: "c2c",
		targetId: "A1B2C3",
		senderId: "A1B2C3",
		content: "hello",
		messageId: "m1",
		timestamp: 1_700_000_000_000,
		...overrides,
	};
}

describe("peer id 编解码", () => {
	test("id 里不含 URL authority 会误解析的字符", () => {
		const id = encodePeerId("c2c", "A1:B2/C3 D4");
		expect(id).toBe("qq-c2c-a1-b2-c3-d4");
		expect(decodePeerId(id)).toEqual({ scope: "c2c", targetId: "a1-b2-c3-d4" });
	});

	test("群与私聊 id 互不混淆", () => {
		expect(encodePeerId("group", "G1")).toBe("qq-group-g1");
		expect(decodePeerId("qq-group-g1")?.scope).toBe("group");
	});

	test("非本扩展的 id 返回 undefined", () => {
		expect(decodePeerId("Reviewer")).toBeUndefined();
		expect(decodePeerId("qq-guild-1")).toBeUndefined();
		expect(decodePeerId("qq-c2c-")).toBeUndefined();
	});

	test("sanitizeIdPart 收敛为小写 id 安全字符", () => {
		expect(sanitizeIdPart(" A B ")).toBe("a-b");
	});
});

describe("formatInboundBody", () => {
	test("私聊：正文 + 署名 + 回复指引（模型必须显式发，渠道不代发）", () => {
		// 显示名保留 openid 原始大小写（QQ 的 openid 是大写十六进制），便于人眼比对。
		expect(formatInboundBody(event(), 5)).toBe(
			'[私聊 A1B2C3] hello\n\n回复：qq 工具 {"action":"send","peer":"qq-c2c-a1b2c3","text":"<正文>"}',
		);
	});

	test("群聊：带群/成员标识与引用消息", () => {
		const body = formatInboundBody(
			event({ scope: "group", targetId: "G123456789", senderId: "M987654321", senderName: "老王", content: "@bot 在吗", quote: "上一条消息" }),
			5,
		);
		expect(body).toContain("[群 G1234567… · 成员 老王] @bot 在吗");
		expect(body).toContain("引用消息：上一条消息");
	});

	test("附件按类型标注，语音带 ASR，全部附 URL", () => {
		const body = formatInboundBody(
			event({
				content: "",
				attachments: [
					{ contentType: "image/png", url: "https://c2c.example/1.png" },
					{ contentType: "audio/silk", url: "https://c2c.example/2.silk", asrText: "语音转文字" },
					{ contentType: "file", url: "https://c2c.example/3.pdf", filename: "报告.pdf" },
				],
			}),
			5,
		);
		expect(body).toContain("[图片]");
		expect(body).toContain("https://c2c.example/1.png");
		expect(body).toContain("[语音] ASR: 语音转文字");
		expect(body).toContain("[文件 报告.pdf]");
	});

	test("群内历史按上限截取并压平成单行", () => {
		const history = Array.from({ length: 8 }, (_, index) => ({
			senderId: `M${index}`,
			content: `line\n${index}`,
			timestamp: index,
		}));
		const body = formatInboundBody(event({ scope: "group", targetId: "G1", mentioned: true, history }), 3);
		expect(body).toContain("[群内最近 3 条]");
		expect(body.split("\n").filter(line => line.startsWith("- "))).toHaveLength(3);
		expect(body).toContain("- M5: line 5");
	});

	test("超长正文截断并注明", () => {
		const body = formatInboundBody(event({ content: "x".repeat(9_000) }), 5);
		expect(body.length).toBeLessThan(8_200);
		expect(body).toContain("内容过长已截断");
	});

	test("回复指引在正文被截断后依然完整（指引必须在最后）", () => {
		const body = formatInboundBody(event({ content: "x".repeat(9_000) }), 5);
		expect(body.endsWith('回复：qq 工具 {"action":"send","peer":"qq-c2c-a1b2c3","text":"<正文>"}')).toBe(true);
	});
});

describe("formatInboundTranscriptText", () => {
	test("写正文 + 引用 + 附件 URL（群文件下载用），不含群历史与回复指引", () => {
		const text = formatInboundTranscriptText(
			event({
				content: "",
				quote: "被引用的内容",
				attachments: [
					{ contentType: "file", filename: "报告.pdf", url: "https://multimedia.nt.qq.com.cn/download?fileid=x&rkey=y" },
					{ contentType: "audio/silk", url: "https://c2c.example/2.silk", asrText: "语音转文字" },
				],
				history: [{ senderId: "M1", content: "旧消息", timestamp: 1 }],
			}),
		);
		expect(text).toBe(
			"引用消息：被引用的内容\n\n" +
				"[文件 报告.pdf]\nhttps://multimedia.nt.qq.com.cn/download?fileid=x&rkey=y\n\n" +
				"[语音] ASR: 语音转文字\nhttps://c2c.example/2.silk",
		);
		expect(text).not.toContain("回复：qq 工具");
		expect(text).not.toContain("旧消息");
	});

	test("正文原样落盘（不截断）", () => {
		const long = "字".repeat(9_000);
		expect(formatInboundTranscriptText(event({ content: long }))).toBe(long);
	});
});
