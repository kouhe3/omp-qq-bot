/**
 * 宿主侧 `/qq` 命令的参数切分。
 *
 * 宿主的自定义命令派发把**原样余量**交给 handler（`agent-session.ts`
 * `#tryExecuteCustomCommand`：`text.slice(spaceIndex + 1)`）——换行、连续空格、缩进都还在。
 * 所以正文不能过 `split(/\s+/)` 预切分：那会把 daemon 发来的多行正文压成一行。
 *
 * 引用（peer id / openid / 别名 / 显示名）允许含空格，而正文跟在引用后面，边界天然有歧义。
 * 取「前 N 个 token」逐个试，**最短命中优先**：最长优先更容易把正文开头的 token 吃进引用里，
 * 那种错会静默发给别人；最短优先的代价只是「被更短的同名引用遮住」，不误发。
 */

/** 前缀引用的 token 上限：别名超过这么多词就按正文处理。 */
const MAX_REFERENCE_TOKENS = 4;

export interface VerbArgs {
	/** 子命令名；空参数返回空串，由调用方兜默认值。 */
	verb: string;
	/** 子命令之后的原样余量（保留内部空白与换行，两侧空白已去）。 */
	restRaw: string;
}

/** `args` → 子命令名 + 原样余量。 */
export function splitVerb(args: string): VerbArgs {
	const head = args.trim();
	const cut = head.search(/\s/);
	if (cut === -1) return { verb: head, restRaw: "" };
	return { verb: head.slice(0, cut), restRaw: head.slice(cut + 1).trim() };
}

export interface ReferenceCandidate {
	/** 可能的引用（前 N 个 token，含 token 之间的空白）。 */
	reference: string;
	/** 该引用之后的正文（首尾空白已去；内部空白与换行原样）。 */
	body: string;
}

/** 按引用长度递增列出候选；没有 token 时返回空数组。 */
export function referenceCandidates(restRaw: string): ReferenceCandidate[] {
	const text = restRaw.trim();
	if (!text) return [];
	const candidates: ReferenceCandidate[] = [];
	const token = /\S+/g;
	let match: RegExpExecArray | null;
	while ((match = token.exec(text)) !== null) {
		const end = match.index + match[0].length;
		candidates.push({ reference: text.slice(0, end), body: text.slice(end).replace(/^\s+/, "") });
		if (candidates.length >= MAX_REFERENCE_TOKENS) break;
	}
	return candidates;
}

/**
 * 逐个候选 resolve，**第一个命中的当引用**，其后全是正文。
 * `resolve` 对 `undefined` 之外的返回值一律算命中（peer 记录不会是 falsy）。
 */
export function pickReference<T>(
	candidates: readonly ReferenceCandidate[],
	resolve: (reference: string) => T | undefined,
): { target: T; reference: string; body: string } | undefined {
	for (const candidate of candidates) {
		const target = resolve(candidate.reference);
		if (target !== undefined) return { target, reference: candidate.reference, body: candidate.body };
	}
	return undefined;
}
