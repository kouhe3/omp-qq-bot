/**
 * 状态栏文案（`ctx.ui.setStatus("qq", …)`）。
 *
 * 人体工学的前提：多开会话时只有持有单实例锁的那个在收 QQ 消息，所以每个会话都
 * 必须一眼看出「我到底连没连」，以及「没连的话是谁在收、怎么接手」。
 * 另外「已启动」不等于「连上了」：websocket 要等网关 ready，别把「连接中」说成已连接。
 */
export interface QqStatusInput {
	/** 凭据是否齐全（mock 传输层不需要）。 */
	configured: boolean;
	transport: "sdk" | "mock";
	/** 本会话持有渠道且传输层已启动。 */
	started: boolean;
	/** 传输层真的连上了（mock 启动即连上；websocket 等网关 ready）。 */
	ready: boolean;
	/** 最近一次启动/连接失败；有值时优先提示（用户要的是「怎么办」）。 */
	failed: boolean;
	/** 本进程持有单实例锁。 */
	owned: boolean;
	/** 未持有时占用者的 pid。 */
	holderPid?: number;
	/** 已知 QQ 会话数。 */
	peers: number;
}

export function qqStatusText(input: QqStatusInput): string {
	if (input.transport === "sdk" && !input.configured) return "QQ ⨯ 未配置";
	if (input.failed) return "QQ ⚠ 连接失败（/qq connect 重试）";
	// 不用 "·"：状态栏多段之间就是用 "·" 拼的，会看不出边界。
	if (input.started && input.ready) return `QQ ● 已连接（${input.peers} 会话）`;
	if (input.started) return "QQ ◌ 连接中…";
	if (input.owned) return "QQ ○ 已接管未运行";
	if (input.holderPid !== undefined) return `QQ ○ 其它进程持有（pid ${input.holderPid}）`;
	return "QQ ○ 未连接（/qq connect）";
}

/** 只要状态栏那一格（TUI 的 ctx.ui；其它模式是 no-op 桩）。 */
export interface StatusUiHost {
	setStatus(key: string, text: string | undefined): void;
}

/** 状态栏的 key，清理时用同一个。 */
export const QQ_STATUS_KEY = "qq";

export function applyQqStatus(ui: StatusUiHost, input: QqStatusInput): void {
	ui.setStatus(QQ_STATUS_KEY, qqStatusText(input));
}
