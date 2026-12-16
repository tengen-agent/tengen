/** Plain session row data for project sidebar views (host maps domain types). */
export interface ProjectSessionRowItem {
	path: string;
	label: string;
	active: boolean;
	renaming: boolean;
	running: boolean;
	scheduled: boolean;
}

export type ProjectTypeIconKey = "normal" | "flowing" | "batch";

export const PROJECT_TYPE_ICONS: Record<ProjectTypeIconKey, string> = {
	normal: "icon-[tabler--folder]",
	flowing: "icon-[solar--transfer-horizontal-linear]",
	batch: "icon-[tabler--folders]",
};

export const REMOTE_PROJECT_ICON = "icon-[tabler--folder-share]";

export const DEFAULT_VISIBLE_SESSIONS = 5;

/** 会话列表上的一个命令；文案由宿主解析好再传入。 */
export interface SessionListCommand {
	label: string;
	onSelect: () => void;
}

/** 列表底部的「更多」：分批展开，或侧栏已到上限时打开完整会话列表。 */
export interface SessionListMoreCommand extends SessionListCommand {
	kind: "expand" | "viewAll";
}
export const VIRTUAL_SESSION_ROW_HEIGHT = 34;
export const VIRTUAL_SESSION_OVERSCAN = 120;
