/**
 * 群聊 @ 判定：QQ 的 GROUP_AT_MESSAGE_CREATE 事件不带 mentions 字段，
 * 必须按事件类型直接认定已 @，否则所有群 @ 消息都会被 requireMention 挡掉。
 */
import { describe, expect, test } from "bun:test";
import { isGroupMentioned } from "../src/transports/sdk";

describe("isGroupMentioned", () => {
	test("GROUP_AT_MESSAGE_CREATE 且无 mentions 字段：算 @", () => {
		expect(isGroupMentioned({ rawEventType: "GROUP_AT_MESSAGE_CREATE" })).toBe(true);
	});

	test("普通群消息且无 mentions：不算 @", () => {
		expect(isGroupMentioned({ rawEventType: "GROUP_MESSAGE_CREATE" })).toBe(false);
	});

	test("普通群消息但 mentions 标了 is_you：算 @", () => {
		expect(
			isGroupMentioned({
				rawEventType: "GROUP_MESSAGE_CREATE",
				mentions: [{ is_you: false }, { is_you: true }],
			}),
		).toBe(true);
	});

	test("mentions 只有别人：不算 @", () => {
		expect(
			isGroupMentioned({
				rawEventType: "GROUP_MESSAGE_CREATE",
				mentions: [{ is_you: false }],
			}),
		).toBe(false);
	});
});
