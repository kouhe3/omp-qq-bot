/**
 * 入站注入面：`pi.sendMessage` 的参数形状与净化。
 *
 * 这是「QQ 消息怎么进上下文」的唯一入口，参数写错就是「收不到消息」——
 * 所以逐字钉住：投递模式是 `deliverAs: "steer"`（宿主 `#dispatchCustomMessage`：
 * 流式中 → `agent.steer(message)` 打断当前 run，空闲 + `triggerTurn` → 起一轮），
 * 显示靠 `display: true`。改成 `aside` 会让入站不再打断正在跑的一轮。
 */
import { describe, expect, test } from "bun:test";
import { createHostSink, QQ_INCOMING_TYPE } from "../src/bridge";
import { silentLogger, type QqLogger } from "../src/log";

interface Captured {
	message: { customType: string; content: string; display: boolean; attribution: string };
	options: { deliverAs: string; triggerTurn: boolean };
}

function sinkWith(logger: QqLogger = silentLogger) {
	const captured: Captured[] = [];
	const sink = createHostSink({
		inject: {
			sendMessage: (message, options) => {
				captured.push({ message, options });
			},
		},
		logger,
	});
	return { sink, captured };
}

const delivery = (body: string) => ({ messageId: "m1", from: "qq-c2c-abc", body, ts: 1 });

describe("createHostSink", () => {
	test("注入成 steer + triggerTurn 的 qq:incoming 自定义消息", () => {
		const { sink, captured } = sinkWith();
		sink(delivery("[私聊 A1B2] 你好"));
		expect(captured).toHaveLength(1);
		expect(captured[0]?.message).toEqual({
			customType: QQ_INCOMING_TYPE,
			content: "[私聊 A1B2] 你好",
			display: true,
			attribution: "agent",
		});
		expect(captured[0]?.options).toEqual({ deliverAs: "steer", triggerTurn: true });
	});

	test("剥掉转义/控制字符（正文会进不做转义的 TUI 组件）", () => {
		const { sink, captured } = sinkWith();
		sink(delivery("好\u001b[31m红\u001b]0;pwned\u0007\r\n下一行"));
		expect(captured[0]?.message.content).toBe("好红\n下一行");
	});

	test("正文只剩控制字符/空白：不注入，只记 warn", () => {
		const warnings: string[] = [];
		const { sink, captured } = sinkWith({
			...silentLogger,
			warn: message => {
				warnings.push(message);
			},
		});
		sink(delivery("\u001b[0m\u0007 \n "));
		expect(captured).toHaveLength(0);
		expect(warnings).toEqual(["QQ 入站正文为空，未注入"]);
	});
});
