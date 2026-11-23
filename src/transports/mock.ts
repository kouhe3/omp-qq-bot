/**
 * mock 传输层：把入站消息写成目录里的 JSON 文件，把出站消息追加到 outbox.jsonl。
 *
 * 用途有两个，都不是玩具：
 * 1. 没有 QQ 开放平台凭据时，也能端到端验证「QQ 消息 → 注入主会话 → 模型 →
 *    `qq` 工具 send → 出站」整条链路（见 test/e2e-mock.ts）。
 * 2. 排查桥接问题时可把真实网关换成本地文件，隔离 SDK/网络因素。
 *
 * 入站文件 = `InboundEvent` 的 JSON（见 src/types.ts），文件名随意，处理后
 * 改名加 `.done` 后缀。
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import type { QqLogger } from "../log";
import { isPanelItem, type PanelApi, type PanelRecord } from "../panels";
import type { InboundEvent, MediaSource, OutboundTarget, QqTransport } from "../types";

/** 目录布局：inbox/ 入站 JSON，outbox.jsonl 出站记录。 */
export const MOCK_INBOX_DIRNAME = "inbox";
export const MOCK_OUTBOX_FILENAME = "outbox.jsonl";

/**
 * 文件里没写 `messageId` 时的兜底 id：同一毫秒内读两份文件也必须不同，
 * 否则渠道层的幂等表（src/inbound-dedupe.ts）会把它们当成同一条消息。
 */
let fallbackSeq = 0;
function fallbackMessageId(): string {
	fallbackSeq += 1;
	return `mock-${Date.now()}-${fallbackSeq}`;
}

export interface MockTransportOptions {
	/** 基目录（不存在会自动创建）。 */
	dir: string;
	logger: QqLogger;
	onInbound: (event: InboundEvent) => void | Promise<void>;
	pollMs?: number;
	/** 宿主托管定时器；缺省回退到裸 setInterval（自带 try/catch 与 unref）。 */
	setInterval?: (fn: () => void, ms: number) => Timer;
	clearInterval?: (handle: Timer) => void;
}

/** 从任意 JSON 收窄成 InboundEvent；字段不符直接丢弃。 */
function readInboundEvent(raw: unknown): InboundEvent | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	if (!("scope" in raw) || (raw.scope !== "c2c" && raw.scope !== "group")) return undefined;
	if (!("targetId" in raw) || typeof raw.targetId !== "string" || !raw.targetId) return undefined;
	if (!("content" in raw) || typeof raw.content !== "string") return undefined;
	const senderId = "senderId" in raw && typeof raw.senderId === "string" ? raw.senderId : raw.targetId;
	const messageId = "messageId" in raw && typeof raw.messageId === "string" ? raw.messageId : fallbackMessageId();
	const timestamp = "timestamp" in raw && typeof raw.timestamp === "number" ? raw.timestamp : Date.now();
	const event: InboundEvent = { scope: raw.scope, targetId: raw.targetId, senderId, content: raw.content, messageId, timestamp };
	if ("senderName" in raw && typeof raw.senderName === "string") event.senderName = raw.senderName;
	if ("mentioned" in raw && typeof raw.mentioned === "boolean") event.mentioned = raw.mentioned;
	if ("quote" in raw && typeof raw.quote === "string") event.quote = raw.quote;
	if ("attachments" in raw && Array.isArray(raw.attachments)) {
		event.attachments = raw.attachments.flatMap(entry => {
			if (!entry || typeof entry !== "object") return [];
			if (!("url" in entry) || typeof entry.url !== "string") return [];
			const contentType = "contentType" in entry && typeof entry.contentType === "string" ? entry.contentType : "file";
			return [
				{
					contentType,
					url: entry.url,
					...("filename" in entry && typeof entry.filename === "string" ? { filename: entry.filename } : {}),
					...("asrText" in entry && typeof entry.asrText === "string" ? { asrText: entry.asrText } : {}),
				},
			];
		});
	}
	if ("history" in raw && Array.isArray(raw.history)) {
		event.history = raw.history.flatMap(entry => {
			if (!entry || typeof entry !== "object") return [];
			if (!("content" in entry) || typeof entry.content !== "string") return [];
			const senderId = "senderId" in entry && typeof entry.senderId === "string" ? entry.senderId : "";
			const timestamp = "timestamp" in entry && typeof entry.timestamp === "number" ? entry.timestamp : Date.now();
			return [{ senderId, content: entry.content, timestamp }];
		});
	}
	return event;
}

interface PanelCreateBody {
	scope: string;
	targetType: string;
	panel?: PanelRecord["panel"];
}

/** `POST /v2/panels` 请求体收窄；缺字段就抛（mock 也应当暴露非法请求）。 */
function readPanelCreateBody(body: unknown): PanelCreateBody {
	if (!body || typeof body !== "object") throw new Error("mock api: 面板请求体必须是对象");
	if (!("scope" in body) || typeof body.scope !== "string") throw new Error("mock api: 面板缺 scope");
	const targetType = "target_type" in body && typeof body.target_type === "string" ? body.target_type : "all";
	const result: PanelCreateBody = { scope: body.scope, targetType };
	if ("panel" in body && body.panel && typeof body.panel === "object") {
		const panel = body.panel;
		result.panel = {};
		if ("items" in panel && Array.isArray(panel.items)) result.panel.items = panel.items.filter(isPanelItem);
		if ("remark" in panel && typeof panel.remark === "string") result.panel.remark = panel.remark;
		if ("version" in panel && typeof panel.version === "number") result.panel.version = panel.version;
	}
	return result;
}

export class MockTransport implements QqTransport {
	readonly kind = "mock" as const;
	readonly #options: MockTransportOptions;
	#timer?: Timer;
	#polling = false;
	/** 面板内存态，用来验证幂等：第二次安装应命中已有面板。 */
	readonly #panels: PanelRecord[] = [];

	constructor(options: MockTransportOptions) {
		this.#options = options;
	}

	/** 与真实 ApiGateway 同形的假实现：记录调用，返回结构化响应。 */
	get api(): PanelApi {
		return {
			get: async (requestPath, query) => {
				if (requestPath !== "/v2/panels") throw new Error(`mock api 未实现 GET ${requestPath}`);
				const scope = query?.scope;
				this.#append({ op: "panel-list", scope });
				const records = scope ? this.#panels.filter(record => record.scope === scope) : this.#panels;
				return { records, next_cursor: "", is_end: true };
			},
			post: async (requestPath, body) => {
				if (requestPath !== "/v2/panels") throw new Error(`mock api 未实现 POST ${requestPath}`);
				this.#append({ op: "panel-create", body });
				const parsed = readPanelCreateBody(body);
				const panelId = `mock-panel-${this.#panels.length + 1}`;
				this.#panels.push({
					panel_id: panelId,
					scope: parsed.scope,
					target_type: parsed.targetType,
					panel: parsed.panel,
				});
				return { panel_id: panelId };
			},
		};
	}

	get inboxDir(): string {
		return path.join(this.#options.dir, MOCK_INBOX_DIRNAME);
	}

	get outboxPath(): string {
		return path.join(this.#options.dir, MOCK_OUTBOX_FILENAME);
	}

	async start(): Promise<void> {
		mkdirSync(this.inboxDir, { recursive: true });
		mkdirSync(this.#options.dir, { recursive: true });
		await this.#poll();
		const interval = this.#options.pollMs ?? 250;
		const tick = (): void => {
			void this.#poll();
		};
		this.#timer = this.#options.setInterval
			? this.#options.setInterval(tick, interval)
			: (() => {
					const handle = setInterval(() => {
						// 裸定时器里的异常会升级成进程级 uncaughtException 并拆掉会话，必须自吞。
						try {
							tick();
						} catch (error) {
							this.#options.logger.error("mock 轮询失败", { error: String(error) });
						}
					}, interval);
					handle.unref?.();
					return handle;
				})();
	}

	async stop(): Promise<void> {
		if (this.#timer === undefined) return;
		if (this.#options.clearInterval) this.#options.clearInterval(this.#timer);
		else clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/** mock 没有握手：目录可扫就算连上（状态栏据此显示「已连接」）。 */
	isConnected(): boolean {
		return this.#timer !== undefined;
	}

	/** 扫描 inbox：逐个投递并改名 `.done`，避免重复投递。 */
	async #poll(): Promise<void> {
		if (this.#polling) return;
		this.#polling = true;
		try {
			const entries = readdirSync(this.inboxDir).filter(name => name.endsWith(".json")).sort();
			for (const name of entries) {
				const file = path.join(this.inboxDir, name);
				let event: InboundEvent | undefined;
				try {
					event = readInboundEvent(JSON.parse(readFileSync(file, "utf8")));
				} catch (error) {
					this.#options.logger.error("mock 入站文件无法解析", { file, error: String(error) });
				}
				if (!event) {
					renameSync(file, `${file}.bad`);
					continue;
				}
				try {
					await this.#options.onInbound(event);
					renameSync(file, `${file}.done`);
				} catch (error) {
					this.#options.logger.error("mock 入站投递失败", { file, error: String(error) });
					renameSync(file, `${file}.failed`);
				}
			}
		} finally {
			this.#polling = false;
		}
	}

	#append(record: Record<string, unknown>): void {
		appendFileSync(this.outboxPath, `${JSON.stringify({ ts: Date.now(), ...record })}\n`, "utf8");
	}

	async sendText(target: OutboundTarget, text: string): Promise<void> {
		this.#append({ op: "text", scope: target.scope, targetId: target.targetId, msgId: target.msgId, text });
	}

	async sendMedia(target: OutboundTarget, media: MediaSource & { kind: string }): Promise<void> {
		this.#append({
			op: "media",
			scope: target.scope,
			targetId: target.targetId,
			msgId: target.msgId,
			kind: media.kind,
			path: media.path,
			url: media.url,
			fileName: media.fileName,
			content: media.content,
			bytes: media.bytes?.length ?? 0,
		});
	}

	async sendTyping(target: OutboundTarget): Promise<void> {
		this.#append({ op: "typing", scope: target.scope, targetId: target.targetId, msgId: target.msgId });
	}
}
