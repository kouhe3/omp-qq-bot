/**
 * 把可能挂死的异步调用收敛成有界等待。
 *
 * 宿主对扩展 handler 有硬超时（30s），超时会被记成全扩展报错（`handler timed out
 * after 30000ms`）。渠道代码里任何一次网络挂起（网关 start、平台发消息、REST）
 * 都不该升级成那个错误，所以所有出网调用都在渠道层过一遍这里。
 *
 * 定时器用裸 `setTimeout`：回调只 reject 一个 promise，不抛错，因此不会变成
 * 进程级 uncaughtException（那是裸定时器真正的危险，见 README §6.1）。
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	let handle: Timer | undefined;
	const raced = Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			handle = setTimeout(() => reject(new Error(`${what}超时（${ms}ms）`)), ms);
		}),
	]);
	// 超时先赢下时，原 promise 迟到的 rejection 仍算「已处理」，不会变成 unhandledRejection。
	void raced.catch(() => {});
	try {
		return await raced;
	} finally {
		clearTimeout(handle);
	}
}

/** 渠道层出网调用的默认预算（单位 ms）；单测可注入更小的值。 */
export interface ChannelTimeouts {
	/** 启动接收事件：SDK 的 WS 模式在 stop 前不会 resolve，必须给上限。 */
	start: number;
	/** 发文本/媒体/输入态。 */
	send: number;
	/** 停止并释放资源。 */
	stop: number;
	/** REST 直连（指令面板等）。 */
	api: number;
}

export const DEFAULT_CHANNEL_TIMEOUTS: ChannelTimeouts = {
	// 启动预算只等「首个结果」（ready 或启动期报错）；超时视为仍在连接中。
	start: 15_000,
	send: 15_000,
	stop: 5_000,
	api: 15_000,
};
