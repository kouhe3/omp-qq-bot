/**
 * `qq` 工具：QQ 渠道唯一的模型侧收发面。
 *
 * QQ 会话不是 omp 子会话，`write agent://…` 到不了它：回消息用 `send`、看完整
 * 消息用 `log`，另有 list/status/media/alias/panel。常驻（loadMode=essential），
 * 否则模型看不到它。
 */
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ChannelStatus } from "./channel";
import type { QqLogger } from "./log";
import type { PanelInstallResult } from "./panels";
import { describePeer, type PeerDirectory, type PeerRecord } from "./peers";
import { stripControl } from "./sanitize";
import { formatTranscriptDigest, type TranscriptEntry } from "./transcript";
import type { MediaKind } from "./types";

export interface QqToolDeps {
	peers: PeerDirectory;
	channel: {
		sendText(peer: PeerRecord, text: string): Promise<void>;
		sendMedia(peer: PeerRecord, kind: MediaKind, source: { path?: string; url?: string; fileName?: string; content?: string }): Promise<void>;
		status(): ChannelStatus;
	};
	logger: QqLogger;
	/** peer 转录（`log` 动作读最近原文；正文不截断）。 */
	transcripts: { tail(peerId: string, limit: number): TranscriptEntry[]; pathFor(peerId: string): string };
	/** 渠道启动前的配置提示（缺凭据等）。 */
	notes: string[];
	/** 用 REST API（`/v2/panels`）注册/复用 QQ 指令面板。 */
	installPanel(): Promise<PanelInstallResult>;
}

const MEDIA_KINDS: readonly MediaKind[] = ["image", "video", "voice", "file"];

/** 所有分支共用的 details 形状，避免 registerTool 从分支联合里推出发散类型。 */
interface QqToolDetails {
	action: string;
	peers?: PeerRecord[];
	status?: ChannelStatus;
	notes?: string[];
	panel?: PanelInstallResult;
}


export function defineQqTool(pi: ExtensionAPI, getDeps: () => QqToolDeps | undefined) {
	const z = pi.zod;
	return {
		name: "qq",
		label: "QQ",
		description:
			"QQ 消息渠道（外部聊天，不是 omp 子会话：write agent://… 到不了它）。回消息用 send（peer + text）；list 查已知会话、log 读最近若干条完整消息、media 发图片/视频/语音/文件、status 看连接状态、alias 给长 openid 起人话名。入站卡片正文超过 8000 字符会被截断（出站不截断），要原文用 log；群里未 @ 的旁听消息（需 QQ 平台开启接收全部消息）也在转录里，附件/群文件会带下载 URL，用 log 取出来下载。模型/人在 QQ 里说的都得用本工具回，宿主不会代发。",
		loadMode: "essential" as const,
		approval: "write" as const,
		parameters: z.object({
			action: z.enum(["list", "status", "media", "alias", "send", "panel", "log"]).describe("操作类型"),
			peer: z.string().optional().describe("peer id / openid / 别名（list、status 不需要）"),
			text: z.string().optional().describe("send：文本内容"),
			path: z.string().optional().describe("media：本地文件路径"),
			url: z.string().optional().describe("media：远程 URL"),
			kind: z.enum(["image", "video", "voice", "file"]).optional().describe("media：媒体类型，默认按扩展名判断"),
			name: z.string().optional().describe("alias：新名字；media：发送时的文件名"),
			caption: z.string().optional().describe("media：随媒体附带的文字说明"),
			panel: z.boolean().optional().describe("panel：true 时用 REST API 注册/复用 QQ 指令面板"),
			limit: z.number().optional().describe("log：读最近多少条（默认 6，上限 50）"),
		}),
		async execute(
			_toolCallId: string,
			params: {
				action: "list" | "status" | "media" | "alias" | "send" | "panel" | "log";
				peer?: string;
				text?: string;
				path?: string;
				url?: string;
				kind?: MediaKind;
				name?: string;
				caption?: string;
				panel?: boolean;
				limit?: number;
			},
			_signal: AbortSignal | undefined,
			_onUpdate: unknown,
			_ctx: ExtensionContext,
		): Promise<AgentToolResult<QqToolDetails>> {
			const deps = getDeps();
			if (!deps) {
				return {
					content: [{ type: "text" as const, text: "QQ 渠道未初始化（当前会话不是主会话，或扩展尚未收到 session_start）。" }],
					details: { action: params.action } satisfies QqToolDetails,
					isError: true,
				};
			}
			try {
				switch (params.action) {
					case "list": {
						const peers = deps.peers.list();
						if (peers.length === 0) {
							return {
								content: [{ type: "text" as const, text: "还没有任何 QQ 会话；等用户先发一条消息过来。" }],
								details: { action: params.action, peers } satisfies QqToolDetails,
							};
						}
						return {
							content: [
								{
									type: "text" as const,
									text: [
										`已知 QQ 会话 ${peers.length} 个（回消息：{"action":"send","peer":"<id>","text":"<正文>"}）：`,
										...peers.map(peer => `- ${describePeer(peer)}`),
									].join("\n"),
								},
							],
							details: { action: params.action, peers } satisfies QqToolDetails,
						};
					}
					case "log": {
						const peer = params.peer
							? deps.peers.resolve(params.peer)
							: deps.peers.list().length === 1
								? deps.peers.list()[0]
								: undefined;
						if (!peer) throw new Error(`找不到 QQ 会话：${params.peer ?? "(未提供 peer)"}`);
						const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 6)));
						const file = deps.transcripts.pathFor(peer.id);
						return {
							content: [
								{
									type: "text" as const,
									text: formatTranscriptDigest(deps.transcripts.tail(peer.id, limit), file),
								},
							],
							details: { action: params.action, peers: [peer] } satisfies QqToolDetails,
						};
					}
					case "status": {
						const status = deps.channel.status();
						const lines = [
							`渠道：${status.running ? "运行中" : "未运行"}（transport=${status.transport}）` +
								(status.running ? `· 网关${status.connected ? "已连接" : "连接中"}` : ""),
							`凭据：${status.configured ? `已配置（appId=${status.appId}）` : "未配置"}`,
							`已登记 peer：${status.peers}`,
							// 没在收的时候，人和模型都该知道怎么让本会话接手（人是唯一的执行者）。
							...(status.running ? [] : ["接手方式：在 TUI 里执行 /qq connect（抢单实例锁并开始收消息）"]),
							...deps.notes.map(note => `· ${note}`),
						];
						return {
							content: [{ type: "text" as const, text: lines.join("\n") }],
							details: { action: params.action, status, notes: deps.notes } satisfies QqToolDetails,
						};
					}
					case "media": {
						const peer = params.peer ? deps.peers.resolve(params.peer) : undefined;
						if (!peer) throw new Error(`找不到 QQ 会话：${params.peer ?? "(未提供 peer)"}`);
						const source = { path: params.path, url: params.url, fileName: params.name, content: params.caption };
						const kind = params.kind ?? (params.path ? guessMediaKind(params.path) : "file");
						await deps.channel.sendMedia(peer, kind, source);
						return {
							content: [{ type: "text" as const, text: `已发送 ${kind} 到 ${peer.id}${peer.alias ? `（${peer.alias}）` : ""}` }],
							details: { action: params.action, peers: [peer] } satisfies QqToolDetails,
						};
					}
					case "alias": {
						const peer = params.peer ? deps.peers.resolve(params.peer) : undefined;
						if (!peer) throw new Error(`找不到 QQ 会话：${params.peer ?? "(未提供 peer)"}`);
						if (!deps.peers.alias(peer.id, params.name ?? "")) throw new Error(`设置别名失败：${peer.id}`);
						// 回显过 stripControl：工具结果会进 TUI 转录，而本条正文来自模型（可能被入站消息
						// 提示注入影响），别让 ESC/OSC 从这里进终端（见 src/sanitize.ts 的 SEC-001）。
						const shown = stripControl(params.name ?? "");
						return {
							content: [{ type: "text" as const, text: `已把 ${peer.id} 标记为「${shown}」` }],
							details: { action: params.action, peers: [peer] } satisfies QqToolDetails,
						};
					}
					case "send": {
						const peer = params.peer ? deps.peers.resolve(params.peer) : undefined;
						if (!peer) throw new Error(`找不到 QQ 会话：${params.peer ?? "(未提供 peer)"}`);
						if (!params.text?.trim()) throw new Error("send 需要 text");
						await deps.channel.sendText(peer, params.text);
						return {
							content: [{ type: "text" as const, text: `已发送到 ${peer.id}` }],
							details: { action: params.action, peers: [peer] } satisfies QqToolDetails,
						};
					}
					case "panel": {
						const result = await deps.installPanel();
						return {
							content: [{ type: "text" as const, text: result.note }],
							details: { action: params.action, panel: result } satisfies QqToolDetails,
						};
					}
					default:
						throw new Error(`未知 action：${String(params.action)}`);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				deps.logger.warn("qq 工具执行失败", { action: params.action, error: message });
				return {
					content: [{ type: "text" as const, text: `失败：${message}` }],
					details: { action: params.action } satisfies QqToolDetails,
					isError: true,
				};
			}
		},
	};
}

/** 按扩展名猜媒体类型（QQ 要求显式指定 file_type）。 */
function guessMediaKind(filePath: string): MediaKind {
	const ext = filePath.slice(filePath.lastIndexOf(".") + 1).toLowerCase();
	if (["jpg", "jpeg", "png", "gif", "webp", "bmp"].includes(ext)) return "image";
	if (["mp4", "mov", "m4v", "avi", "mkv"].includes(ext)) return "video";
	if (["mp3", "wav", "silk", "ogg", "amr", "m4a"].includes(ext)) return "voice";
	return MEDIA_KINDS.includes(ext as MediaKind) ? (ext as MediaKind) : "file";
}
