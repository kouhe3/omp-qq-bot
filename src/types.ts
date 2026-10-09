import type { PanelApi } from "./panels";

/**
 * 扩展内部数据契约。
 *
 * 刻意与 `@tencent-connect/qqbot-nodejs` 以及 omp 宿主脱钩：核心（policy /
 * peer 目录 / channel）只认这里的类型，真实 SDK 与测试用 mock 分别在自己的
 * transport 里做双向映射，核心因此可以在 `bun test` 下无网络单测。
 */

/** 会话类型：目前只接私聊（c2c）与群聊（group）；频道/guild 不在 v1 范围。 */
export type PeerScope = "c2c" | "group";

/** 附件摘要（QQ 只给 URL，不给字节流）。 */
export interface InboundAttachment {
	contentType: string;
	url: string;
	filename?: string;
	/** 语音消息的 ASR 文本（QQ 服务端识别）。 */
	asrText?: string;
}

/** 一条已归一化的入站 QQ 消息。 */
export interface InboundEvent {
	scope: PeerScope;
	/** c2c → 用户 openid；group → 群 openid。 */
	targetId: string;
	/** 发送者 openid（群聊里是发言成员的 openid）。 */
	senderId: string;
	senderName?: string;
	/** 已清洗的正文（去掉了 <@!appid> 等标记）。 */
	content: string;
	/** QQ 消息 id：出站被动回复的凭据（`msg_id`），也用于去重/追溯。 */
	messageId: string;
	/** epoch ms。 */
	timestamp: number;
	/** 群聊里是否 @ 了机器人。 */
	mentioned?: boolean;
	attachments?: InboundAttachment[];
	/** 被引用/回复的消息正文（若能解析）。 */
	quote?: string;
	/** 群聊最近若干条消息（旧→新，不含当前这条），作为上下文。 */
	history?: { senderId: string; senderName?: string; content: string; timestamp: number }[];
}

/** 出站目标。带 `msgId` 即为被动回复（QQ 的回复窗口），否则为主动推送。 */
export interface OutboundTarget {
	scope: PeerScope;
	targetId: string;
	msgId?: string;
}

export type MediaKind = "image" | "video" | "voice" | "file";

/** 出站媒体来源，三种任选其一。 */
export interface MediaSource {
	path?: string;
	url?: string;
	/** 内存字节（测试与生成内容用）。 */
	bytes?: Uint8Array;
	fileName?: string;
	/** 媒体消息附带的文字说明。 */
	content?: string;
}

/**
 * 传输层接口。真实 QQ 网关（SDK）与测试用 mock 都实现它，
 * `QqChannel` 只依赖这个接口。
 */
export interface QqTransport {
	readonly kind: "sdk" | "mock";
	/** QQ OpenAPI 直连（指令面板等未包装的接口用）；mock 传输层也有实现。 */
	readonly api?: PanelApi;
	/**
	 * 启动接收事件。
	 *
	 * 契约：**只承诺「启动动作完成 / 首个结果到达」，不承诺连接生命周期**。
	 * SDK 的 WS 模式在 stop 之前不会 resolve，实现方不能把生命周期 promise
	 * 直接 return（调用方会撞宿主 30s handler 超时）；启动期的真错误才应 reject。
	 */
	start(): Promise<void>;
	/** 停止接收并释放资源。 */
	stop(): Promise<void>;
	/** 传输层当前是否真的连着（websocket 要等网关 ready）。 */
	isConnected?(): boolean;
	sendText(target: OutboundTarget, text: string): Promise<void>;
	sendMedia(target: OutboundTarget, media: MediaSource & { kind: MediaKind }): Promise<void>;
	sendTyping?(target: OutboundTarget): Promise<void>;
}
