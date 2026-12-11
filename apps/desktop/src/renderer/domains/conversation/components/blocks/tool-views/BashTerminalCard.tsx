import { chatDisplayPreferencesAtom } from "@shared/store/atoms";
import { BashTerminal, stripAnsiText } from "@tengen-agent/theme-ui/chat/BashTerminalCard";
import { useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { CopyIconButton } from "./shared/CopyIconButton";
import { formatDurationPrecise, formatPhases, formatStartedAt } from "./shared/format";
import { BACKGROUND_HANDOFF_RE, bashHeaderLabel, type ShellExecutionKind } from "./shared/parse-tool";

/** Local shapes — avoid @shared/store so inventory is not dataHeavy. */
type ToolStatus = "pending" | "success" | "error" | "cancelled";
interface PhaseInfo {
	label: string;
	atMs: number;
}
interface BgTask {
	id: string;
	status: string;
	tail?: string;
	exitCode?: number;
}

const isBackgroundHandoff = (result: string | undefined): boolean =>
	Boolean(result && BACKGROUND_HANDOFF_RE.test(result));

export function resolveBashOutputState({
	result,
	streamingOutput,
	status,
	runInBackground = false,
	backgroundTask,
}: {
	readonly result: string | undefined;
	readonly streamingOutput?: string | undefined;
	readonly status: ToolStatus;
	readonly runInBackground?: boolean;
	readonly backgroundTask?: BgTask;
}): {
	readonly displayResult: string | undefined;
	readonly liveStreamingOutput: string | undefined;
	readonly showBackgroundStatus: boolean;
	readonly backgroundTail: string | undefined;
} {
	if (status === "pending") {
		const liveStreamingOutput = streamingOutput?.length
			? streamingOutput
			: backgroundTask?.tail?.trim()
				? backgroundTask.tail
				: undefined;
		return {
			displayResult: undefined,
			liveStreamingOutput,
			showBackgroundStatus: false,
			backgroundTail: undefined,
		};
	}
	if (!backgroundTask) {
		return {
			displayResult: result,
			liveStreamingOutput: undefined,
			showBackgroundStatus: false,
			backgroundTail: undefined,
		};
	}
	const isHandoff = isBackgroundHandoff(result);
	const isActualBackgroundTask = backgroundTask.status === "running" || runInBackground || isHandoff;
	if (!isActualBackgroundTask) {
		// 同步等待期内已完成的普通命令，其完整输出已在 `result` 中，不再重复渲染后台任务尾日志与状态条。
		return {
			displayResult: result,
			liveStreamingOutput: undefined,
			showBackgroundStatus: false,
			backgroundTail: undefined,
		};
	}
	if (backgroundTask.status === "running") {
		// 真正运行中的后台任务：只保留实时滚底尾日志与运行状态条，避免与给模型的交接文案上下双框堆叠。
		return {
			displayResult: undefined,
			liveStreamingOutput: undefined,
			showBackgroundStatus: true,
			backgroundTail: backgroundTask.tail?.trim() ? backgroundTask.tail : undefined,
		};
	}
	// 已结束的真正后台任务：将真实输出合并到唯一主输出区（带行数、复制与展开收起），底部仅留单行状态条。
	const mergedResult = backgroundTask.tail?.trim() ? backgroundTask.tail : result;
	return {
		displayResult: mergedResult,
		liveStreamingOutput: undefined,
		showBackgroundStatus: true,
		backgroundTail: undefined,
	};
}

function BackgroundTaskTail({ task, tail }: { task: BgTask; tail?: string }): JSX.Element {
	const { t } = useTranslation("chat");
	const statusLine =
		task.status === "running" ? (
			<>
				<span className="icon-[solar--refresh-linear] h-3 w-3 animate-spin" />
				<span className="tool-call-shimmer-text">
					{t("bashTerminalCard.backgroundRunning", { id: task.id })}
				</span>
			</>
		) : (
			<>
				<span
					className={
						task.status === "completed"
							? "icon-[solar--check-circle-linear] h-3 w-3 text-muted-foreground/70"
							: task.status === "killed"
								? "icon-[solar--stop-circle-linear] h-3 w-3"
								: "icon-[solar--close-circle-linear] h-3 w-3 text-destructive"
					}
				/>
				<span>
					{t("bashTerminalCard.backgroundFinished", {
						id: task.id,
						status:
							task.status === "completed"
								? t("bashTerminalCard.statusCompleted")
								: task.status === "killed"
									? t("bashTerminalCard.statusKilled")
									: t("bashTerminalCard.statusFailed"),
					})}
					{task.exitCode !== undefined ? ` (exit ${task.exitCode})` : ""}
				</span>
			</>
		);
	return (
		<BashTerminal.BackgroundTaskTail taskId={task.id} status={task.status} tail={tail}>
			{statusLine}
		</BashTerminal.BackgroundTaskTail>
	);
}

export function BashTerminalCard({
	command,
	result,
	ansiResult,
	streamingOutput,
	streamingAnsiOutput,
	status,
	isError,
	startedAt,
	durationMs,
	phases,
	runInBackground = false,
	backgroundTask,
}: {
	command: string;
	result: string | undefined;
	ansiResult?: string | undefined;
	streamingOutput?: string | undefined;
	streamingAnsiOutput?: string | undefined;
	status: ToolStatus;
	isError: boolean | undefined;
	startedAt: number | undefined;
	durationMs: number | undefined;
	phases: PhaseInfo[] | undefined;
	runInBackground?: boolean;
	backgroundTask?: BgTask;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const { autoCollapseLongCommandOutput } = useAtomValue(chatDisplayPreferencesAtom);
	const outputState = resolveBashOutputState({
		result: ansiResult ?? result,
		streamingOutput: streamingAnsiOutput ?? streamingOutput,
		status,
		runInBackground,
		backgroundTask,
	});
	const copyableOutput = outputState.liveStreamingOutput ?? outputState.displayResult;

	const shellMode: ShellExecutionKind = runInBackground
		? "background"
		: outputState.showBackgroundStatus || isBackgroundHandoff(result)
			? "promoted"
			: "foreground";

	return (
		<BashTerminal.Root
			command={command}
			result={outputState.displayResult}
			streamingOutput={outputState.liveStreamingOutput}
			status={status}
			isError={isError}
			startedAt={startedAt}
			durationMs={durationMs}
			startedAtLabel={startedAt !== undefined ? formatStartedAt(startedAt) : undefined}
			durationLabel={durationMs !== undefined ? formatDurationPrecise(durationMs) : undefined}
			phasesLabel={
				phases && phases.length > 0 && durationMs !== undefined ? formatPhases(phases, durationMs) : undefined
			}
			headerLabel={bashHeaderLabel(status, command, shellMode)}
			autoCollapseLongOutput={autoCollapseLongCommandOutput}
			labels={{
				metaDescription: t("bashTerminalCard.metaDescription"),
				executing: t("bashTerminalCard.executing"),
				meta: "meta",
				outputTitle: t("bashTerminalCard.outputTitle"),
				outputErrorBadge: t("bashTerminalCard.outputErrorBadge"),
				outputLiveBadge: t("bashTerminalCard.outputLiveBadge"),
				linesCount: (count) => t("bashTerminalCard.linesCount", { count }),
				expandCommand: (count) => t("bashTerminalCard.expandCommand", { count }),
				collapseCommand: t("bashTerminalCard.collapseCommand"),
				expandOutput: (count) => t("bashTerminalCard.expandOutput", { count }),
				collapseOutput: t("bashTerminalCard.collapseOutput"),
				expand: t("bashTerminalCard.expand"),
				collapse: t("bashTerminalCard.collapse"),
			}}
		>
			<BashTerminal.Card>
				<BashTerminal.Header>
					<BashTerminal.StatusDot />
					<BashTerminal.HeaderLabel />
					<BashTerminal.CopyAction>
						<CopyIconButton
							showLabel
							getText={() => command}
							label={t("bashTerminalCard.copyCommand")}
						/>
					</BashTerminal.CopyAction>
				</BashTerminal.Header>
				<BashTerminal.Command />
				<BashTerminal.Result>
					{copyableOutput ? (
						<BashTerminal.CopyAction>
							<CopyIconButton
								showLabel
								getText={() => stripAnsiText(copyableOutput)}
								label={t("bashTerminalCard.copyOutput")}
							/>
						</BashTerminal.CopyAction>
					) : null}
				</BashTerminal.Result>
				{outputState.showBackgroundStatus && backgroundTask ? (
					<BackgroundTaskTail task={backgroundTask} tail={outputState.backgroundTail} />
				) : null}
				<BashTerminal.PendingStatus />
				<BashTerminal.Meta />
			</BashTerminal.Card>
		</BashTerminal.Root>
	);
}
