/** 扩展自己用的最小日志面，避免核心模块依赖宿主 logger 的具体类型。 */
export interface QqLogger {
	info(message: string, meta?: Record<string, unknown>): void;
	warn(message: string, meta?: Record<string, unknown>): void;
	error(message: string, meta?: Record<string, unknown>): void;
	debug?(message: string, meta?: Record<string, unknown>): void;
}

/** 测试与无 logger 场景的兜底。 */
export const silentLogger: QqLogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};
