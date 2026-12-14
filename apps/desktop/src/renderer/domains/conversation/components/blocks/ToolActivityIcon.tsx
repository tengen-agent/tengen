import type { ToolCallBlock } from "@shared/store/atoms";
import { ExecutionIcon } from "@tengen-agent/theme-ui/chat/ExecutionIcon";
import { toolIsActive, toolKind } from "../../hooks/useExecutionActivity";
import { toolCallIconColorClass } from "./tool-views/shared/parse-tool";

export function ToolActivityIcon({ block, exportMode }: { block: ToolCallBlock; exportMode: boolean }) {
	const failed = block.status === "error" || block.isError;
	const kind = block.status === "cancelled" ? "cancelled" : failed ? "error" : toolKind(block);
	const active = !exportMode && toolIsActive(block);
	let tone = toolCallIconColorClass(block.status, block.isError, block.uiDetails);
	if (active || (block.toolName === "invoke_skill" && block.status === "success")) tone = "text-primary";
	else if (block.status === "success" && !failed) tone = "text-muted-foreground/70";
	return <ExecutionIcon kind={kind} active={active} className={tone} />;
}
