/**
 * 终端显示的净化：来自聊天消息的文本是**不可信输入**。
 *
 * 背景（安全审查 SEC-001）：`ctx.ui.notify` 在宿主里一路到 pi-tui 的 Text 组件，
 * 那条路径**不做转义**（Text 的注释自述 preserves ANSI codes；宿主只在调用方显式
 * 调 sanitizeText 时才净化）。所以把 QQ 消息原文直接打进 TUI 会让对方用 ESC/OSC
 * 序列操纵运维者的终端（清屏、改标题、伪造输出行、OSC 52 写剪贴板）。
 *
 * 落盘的转录文件仍保留**原文**（那是数据）；只有「要显示给人/模型看」的文本过这里。
 */
const ESC = "\u001b";
/** CSI / OSC / 单字符逃脱序列 + C0（保留 \n \t）+ C1 + DEL。 */
function isForbidden(code: number): boolean {
	if (code === 0x0a || code === 0x09) return false; // \n \t 留着（调用方按行拼接）
	if (code < 0x20 || code === 0x7f) return true; // C0、DEL
	return code >= 0x80 && code <= 0x9f; // C1（含 CSI 单字节形式）
}

/**
 * 剥掉转义序列与控制字符，并把 `\r` 归一成换行边界：
 * 每行一条，避免消息原文伪造出「看起来像 omp 自己输出」的行。
 */
export function stripControl(text: string): string {
	let out = "";
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (text[index] === ESC) {
			const next = text[index + 1];
			if (next === "[") {
				// CSI：ESC [ 参数/中间字节 终止字节（@-~）
				let cursor = index + 2;
				while (cursor < text.length) {
					const c = text.charCodeAt(cursor);
					if (c >= 0x40 && c <= 0x7e) break;
					cursor++;
				}
				index = cursor;
				continue;
			}
			if (next === "]") {
				// OSC：ESC ] … (BEL | ESC \)
				let cursor = index + 2;
				while (cursor < text.length && text.charCodeAt(cursor) !== 0x07) {
					if (text.charCodeAt(cursor) === 0x1b && text[cursor + 1] === "\\") {
						cursor++;
						break;
					}
					cursor++;
				}
				index = cursor;
				continue;
			}
			// 其它 ESC-x 两字节序列
			index++;
			continue;
		}
		if (code === 0x0d) {
			out += "\n";
			// CRLF 只算一个换行；单独的 CR 也当换行（老式 Mac 行尾，或消息里伪造的进度行）。
			if (text.charCodeAt(index + 1) === 0x0a) index++;
			continue;
		}
		if (isForbidden(code)) continue;
		out += text[index];
	}
	return out;
}
