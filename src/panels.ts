/**
 * QQ 指令面板（`/v2/panels`）注册。
 *
 * 平台事实（官方《创建指令面板》/《查询指令面板列表》）：
 * - `POST /v2/panels` 10 QPM；一个机器人最多 20 个面板；一个面板最多 20 个元素；
 * - `scope` ∈ c2c/group/channel/dm；c2c/group 支持 `target_type=specific`
 *   （`user_openids`/`group_openids` 各最多 20 个），channel/dm 只能 `all`；
 * - 元素 `name` ≤14 字符（约 7 个汉字）、`desc` ≤30 字符；`type=command` 时用户
 *   点击会把 `name` 填进输入框；
 * - `panel.remark` 是开发者备注（≤255，不给用户看）——本扩展拿它做幂等键。
 *
 * 幂等策略：先 `GET /v2/panels?scope=…` 找 `remark === PANEL_REMARK` 的记录，
 * 命中就复用，不重复创建（否则每装一次就吃掉 20 个额度里的一个）。
 */
import type { QqLogger } from "./log";

export const PANEL_REMARK = "omp-qqbot";

export interface PanelItem {
	type: "command" | "link";
	/** type=command：点击后填入输入框的内容（≤14 字符）。 */
	name: string;
	/** 面板里展示的说明（≤30 字符）。 */
	desc?: string;
	only_admin?: boolean;
	link?: string;
}

/** QQ OpenAPI 的最小面（`QQBot.api` / mock 都满足）。 */
export interface PanelApi {
	get(path: string, query?: Record<string, string | number | boolean>): Promise<unknown>;
	post(path: string, body?: unknown): Promise<unknown>;
}

export interface PanelRecord {
	panel_id: string;
	scope: string;
	target_type: string;
	panel?: { items?: PanelItem[]; remark?: string; version?: number };
}

export interface PanelInstallResult {
	/** true = 本次新建；false = 已存在（复用）。 */
	created: boolean;
	panelId?: string;
	itemCount: number;
	note: string;
}

/** 命令清单 → 面板元素；名称带 `/` 前缀，点击后可直接作为命令发出。 */
export function buildCommandPanelItems(commands: { name: string; description: string }[]): PanelItem[] {
	return commands.slice(0, 20).map(command => ({
		type: "command" as const,
		name: `/${command.name}`.slice(0, 14),
		desc: command.description.slice(0, 30),
	}));
}

export function isPanelItem(value: unknown): value is PanelItem {
	if (!value || typeof value !== "object") return false;
	if (!("type" in value) || (value.type !== "command" && value.type !== "link")) return false;
	if (!("name" in value) || typeof value.name !== "string") return false;
	return true;
}

function readPanelRecords(raw: unknown): PanelRecord[] {
	if (!raw || typeof raw !== "object" || !("records" in raw) || !Array.isArray(raw.records)) return [];
	const out: PanelRecord[] = [];
	for (const entry of raw.records) {
		if (!entry || typeof entry !== "object") continue;
		if (!("panel_id" in entry) || typeof entry.panel_id !== "string") continue;
		const record: PanelRecord = {
			panel_id: entry.panel_id,
			scope: "scope" in entry && typeof entry.scope === "string" ? entry.scope : "",
			target_type: "target_type" in entry && typeof entry.target_type === "string" ? entry.target_type : "",
		};
		if ("panel" in entry && entry.panel && typeof entry.panel === "object") {
			const panel = entry.panel;
			record.panel = {};
			if ("items" in panel && Array.isArray(panel.items)) {
				record.panel.items = panel.items.filter(isPanelItem);
			}
			if ("remark" in panel && typeof panel.remark === "string") record.panel.remark = panel.remark;
			if ("version" in panel && typeof panel.version === "number") record.panel.version = panel.version;
		}
		out.push(record);
	}
	return out;
}

/** 拉取某场景下的全部面板（游标分页，最多 3 页够用）。 */
export async function listPanels(api: PanelApi, scope: "c2c" | "group"): Promise<PanelRecord[]> {
	const all: PanelRecord[] = [];
	let cursor = "";
	for (let page = 0; page < 3; page += 1) {
		const raw = await api.get("/v2/panels", cursor ? { scope, limit: 50, cursor } : { scope, limit: 50 });
		all.push(...readPanelRecords(raw));
		const next = raw && typeof raw === "object" && "next_cursor" in raw && typeof raw.next_cursor === "string" ? raw.next_cursor : "";
		const isEnd = raw && typeof raw === "object" && "is_end" in raw && raw.is_end === true;
		if (isEnd || !next) break;
		cursor = next;
	}
	return all;
}

export interface EnsurePanelOptions {
	api: PanelApi;
	scope: "c2c" | "group";
	commands: { name: string; description: string }[];
	logger: QqLogger;
}

export async function ensureCommandPanel(options: EnsurePanelOptions): Promise<PanelInstallResult> {
	const { api, scope, logger } = options;
	const items = buildCommandPanelItems(options.commands);
	const existing = (await listPanels(api, scope)).find(record => record.panel?.remark === PANEL_REMARK);
	if (existing) {
		return {
			created: false,
			panelId: existing.panel_id,
			itemCount: existing.panel?.items?.length ?? 0,
			note: `面板已存在（${existing.panel_id}，${existing.panel?.items?.length ?? 0} 个元素）`,
		};
	}
	const raw = await api.post("/v2/panels", {
		scope,
		target_type: "all",
		panel: { items, remark: PANEL_REMARK, version: 1 },
	});
	const panelId = raw && typeof raw === "object" && "panel_id" in raw && typeof raw.panel_id === "string" ? raw.panel_id : undefined;
	logger.info("已创建 QQ 指令面板", { scope, panelId, items: items.length });
	return {
		created: true,
		panelId,
		itemCount: items.length,
		note: `已创建 ${scope} 指令面板${panelId ? `（${panelId}）` : ""}，共 ${items.length} 个元素`,
	};
}
