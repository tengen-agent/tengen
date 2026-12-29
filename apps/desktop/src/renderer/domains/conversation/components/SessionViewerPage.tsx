import { ActivityPanel } from "@domains/activity-panel/components/ActivityPanel";
import { Button } from "@shared/components/ui/button";
import { cn } from "@shared/lib/utils";
import { getSubagentsForSession, pageHeaderRightSlotAtom, subagentsBySessionAtom } from "@shared/store/atoms";
import { useActiveSessionRuntimeIds } from "@shared/workspace/active-session-runtime";
import { createActivityWorkspace } from "@shared/workspace/activity-workspace";
import { useThemeSurface } from "@tengen-agent/theme-sdk/appearance";
import { SessionViewerPageView } from "@tengen-agent/theme-ui/chat";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useAtomValue, useSetAtom } from "jotai";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useSessionViewerPageModel } from "../hooks/useSessionViewerPageModel";
import { ChatExportHost } from "./ChatExportHost";
import { TranscriptConversation } from "./TranscriptConversation";

/** Read-only viewer for external and child sessions. */
export function SessionViewerPage(): JSX.Element {
	const { t } = useTranslation("chat");
	const navigate = useNavigate();
	const origin = useSearch({ strict: false }).origin;
	const activeRuntimeIds = useActiveSessionRuntimeIds();
	const surface = useThemeSurface("chat.sessionViewerPage");
	const model = useSessionViewerPageModel();
	const isSubagent = origin === "subagent" || /(?:^|[\\/])\.subagents[\\/]/u.test(model.path);
	const setHeaderRight = useSetAtom(pageHeaderRightSlotAtom);
	// 路由来源和路径都不是执行权限。只有当前父会话唯一匹配的真实任务可以恢复。
	const runtimeId = origin === "subagent" ? activeRuntimeIds[0] : undefined;
	const tasks = getSubagentsForSession(useAtomValue(subagentsBySessionAtom), runtimeId);
	const matches = tasks.filter((task) => task.parentSessionId === runtimeId && task.sessionFile === model.path);
	const subagent = runtimeId && matches.length === 1 ? { runtimeId, task: matches[0] } : undefined;
	const workspace = useMemo(() => {
		// 子会话是文件查看器，不属于仍在后台活跃的父 Runtime。
		if (isSubagent) return createActivityWorkspace(model.path || "viewer:unbound", null);
		const cwd = model.kbCwd || model.imCwd || null;
		return createActivityWorkspace(
			cwd ?? model.path ?? (model.isKnowledge ? "knowledge:unbound" : "viewer:unbound"),
			cwd,
			activeRuntimeIds,
		);
	}, [activeRuntimeIds, isSubagent, model.imCwd, model.isKnowledge, model.kbCwd, model.path]);
	const header = useMemo(
		() => (
			<div className="flex items-center gap-2 text-[12px] text-muted-foreground">
				{isSubagent ? <Button size="sm" variant="ghost" onClick={() => void navigate({ to: "/" })}>{t("subagentCard.back")}</Button> : null}
				<span className="hidden truncate sm:inline">{t(isSubagent ? "subagentCard.viewerSubtitle" : "sessionViewer.header.subtitle")}</span>
				<span
					className={
						model.isIm
							? "rounded bg-primary/15 px-1.5 py-[1px] text-[10px] font-semibold uppercase tracking-wide text-primary"
							: "rounded bg-muted/60 px-1.5 py-[1px] text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
					}
				>
					{model.isIm ? t("sessionViewer.badge.liveUpdate") : t("sessionViewer.badge.readOnly")}
				</span>
				<Button
					size="icon-xs"
					variant="ghost"
					title={t("sessionViewer.exportButton.title")}
					disabled={model.messages.length === 0 || model.exporting}
					onClick={model.onStartExport}
				>
					<span
						className={
							model.exporting
								? "icon-[mdi--loading] animate-spin text-[14px]"
								: "icon-[mdi--language-html5] text-[14px]"
						}
					/>
				</Button>
				<Button
					size="icon-xs"
					variant="ghost"
					title={
						model.panelOpen
							? t("sessionViewer.panelToggleButton.titleClose")
							: t("sessionViewer.panelToggleButton.titleOpen")
					}
					onClick={model.onTogglePanel}
					className={model.panelOpen ? "bg-accent text-foreground" : ""}
				>
					<span className="icon-[solar--sidebar-minimalistic-linear] -scale-x-100 text-[14px]" />
				</Button>
			</div>
		),
		[
			isSubagent,
			model.exporting,
			model.isIm,
			model.messages.length,
			model.onStartExport,
			model.onTogglePanel,
			model.panelOpen,
			navigate,
			t,
		],
	);

	useEffect(() => {
		setHeaderRight(header);
		return () => setHeaderRight(null);
	}, [header, setHeaderRight]);

	return (
		<SessionViewerPageView
			rootClassName={cn("flex h-full min-w-0 flex-1 flex-col bg-background", surface?.rootClassName)}
			emptyPathLabel={model.emptyPathLabel}
			error={model.error}
			errorPrefix={model.errorPrefix}
			hasPath={Boolean(model.path)}
			exportHost={
				model.exporting ? (
					<ChatExportHost
						messages={model.messages}
						title={model.exportTitle}
						onFinished={model.onExportFinished}
					/>
				) : null
			}
			messageList={
				<>
					{subagent?.task.retryAttempt !== undefined && (
						<div role="status" className="px-3 text-[12px] text-muted-foreground">
							{t("subagentCard.retrying", { attempt: subagent.task.retryAttempt })}
						</div>
					)}
					<TranscriptConversation feedKey={model.path || null} messages={model.messages} workspace={workspace} subagent={subagent} />
				</>
			}
			activityPanel={
				<ActivityPanel
					workspace={workspace}
					enablePluginTabs={false}
					knowledgeHistory={!isSubagent && model.isKnowledge}
					viewerTodos={isSubagent ? model.todoItems : undefined}
				/>
			}
		/>
	);
}
