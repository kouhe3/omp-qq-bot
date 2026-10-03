import { describe, expect, test } from "bun:test";
import { pickReference, referenceCandidates, splitVerb } from "../src/command-args";

describe("splitVerb", () => {
	test("verb 与余量分开，余量保留内部空白与换行", () => {
		expect(splitVerb("send qq-c2c-a1 第一行\n第二行  缩进")).toEqual({
			verb: "send",
			restRaw: "qq-c2c-a1 第一行\n第二行  缩进",
		});
	});

	test("只有 verb / 空参数 / 两侧多余空白", () => {
		expect(splitVerb("list")).toEqual({ verb: "list", restRaw: "" });
		expect(splitVerb("   ")).toEqual({ verb: "", restRaw: "" });
		expect(splitVerb("  list  ")).toEqual({ verb: "list", restRaw: "" });
		expect(splitVerb("log   a   b  ")).toEqual({ verb: "log", restRaw: "a   b" });
	});
});

describe("referenceCandidates", () => {
	test("按引用长度递增；正文保留换行与连续空格", () => {
		const candidates = referenceCandidates("张三 老师\n明天 见  呀");
		expect(candidates[0]).toEqual({ reference: "张三", body: "老师\n明天 见  呀" });
		expect(candidates[1]).toEqual({ reference: "张三 老师", body: "明天 见  呀" });
	});

	test("单个 token 且没有正文时 body 为空串", () => {
		expect(referenceCandidates("qq-c2c-a1")).toEqual([{ reference: "qq-c2c-a1", body: "" }]);
	});

	test("引用最多试到 4 个 token，更长的别名按正文处理", () => {
		expect(referenceCandidates("a b c d e f")).toHaveLength(4);
	});

	test("空参数没有候选", () => {
		expect(referenceCandidates("")).toEqual([]);
		expect(referenceCandidates("   ")).toEqual([]);
	});
});

describe("pickReference", () => {
	const resolve = (known: Record<string, string>) => (reference: string) => known[reference];

	test("最短命中优先，不吃掉正文开头的 token", () => {
		const picked = pickReference(referenceCandidates("张三 老师 你好"), resolve({ 张三: "peer-zhang", "张三 老师": "peer-zhanglaoshi" }));
		expect(picked).toEqual({ target: "peer-zhang", reference: "张三", body: "老师 你好" });
	});

	test("带空格的别名在更短前缀无命中时生效", () => {
		const picked = pickReference(referenceCandidates("张三 老师 明天见"), resolve({ "张三 老师": "peer-zhanglaoshi" }));
		expect(picked).toEqual({ target: "peer-zhanglaoshi", reference: "张三 老师", body: "明天见" });
	});

	test("都没命中返回 undefined（调用方据此报错）", () => {
		expect(pickReference(referenceCandidates("无此人 你好"), resolve({ 张三: "peer-zhang" }))).toBeUndefined();
		expect(pickReference(referenceCandidates(""), resolve({ 张三: "peer-zhang" }))).toBeUndefined();
	});

	test("命中后正文原样（换行/缩进/连续空格）", () => {
		const picked = pickReference(referenceCandidates("alice 第一行\n    第二行  尾"), resolve({ alice: "peer-alice" }));
		expect(picked?.target).toBe("peer-alice");
		expect(picked?.body).toBe("第一行\n    第二行  尾");
	});
});
