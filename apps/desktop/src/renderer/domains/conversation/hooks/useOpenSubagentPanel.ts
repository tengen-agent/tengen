import { activeSessionCwdAtom, selectedSubagentByWorkspaceAtom, subagentKey } from "@shared/store/atoms";
import { useAtomValue, useSetAtom } from "jotai";
import { useOpenActivityTab } from "./useOpenActivityTab";

/** 保留原有标签标识，沿用用户已保存的布局和隐藏设置。 */
export function useOpenSubagentPanel(workspaceId?: string) {
	const cwd = useAtomValue(activeSessionCwdAtom);
	const workspace = workspaceId ?? cwd ?? undefined;
	const open = useOpenActivityTab(workspace);
	const select = useSetAtom(selectedSubagentByWorkspaceAtom);
	return (runtimeId: string, id: string) => {
		if (!workspace) return;
		select((previous) => new Map(previous).set(workspace, subagentKey(runtimeId, id)));
		open("workflow");
	};
}
