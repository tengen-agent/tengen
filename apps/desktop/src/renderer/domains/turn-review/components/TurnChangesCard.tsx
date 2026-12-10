import { Button } from "@shared/components/ui/button";
import { openTurnReviewAtom } from "@shared/store/atoms";
import type { TurnFileChangesRecord } from "@tengen/runtime-core";
import { useSetAtom } from "jotai";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useTurnFileActions, useTurnReviewState } from "../hooks/useSessionTurnReviewState";
import { TurnConflictDialog } from "./TurnConflictDialog";
import { TurnFileRow } from "./TurnFileRow";

const MAX_INLINE_FILES = 8;

export function TurnChangesCard({
	record,
	sessionPath,
	cwd,
	expanded,
	onToggleExpanded,
	readOnly = false,
}: {
	readonly record: TurnFileChangesRecord;
	readonly sessionPath: string | null;
	readonly cwd: string | null;
	readonly expanded: boolean;
	readonly onToggleExpanded: () => void;
	readonly readOnly?: boolean;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const openTurnReview = useSetAtom(openTurnReviewAtom);
	const effectiveCwd = cwd ?? record.cwd;
	const turnState = useTurnReviewState(sessionPath, record.turnId);
	const revertedSet = useMemo(() => new Set(turnState.revertedPaths), [turnState.revertedPaths]);
	const fileActions = useTurnFileActions({
		sessionPath,
		cwd: effectiveCwd,
		turnId: record.turnId,
		items: record.files,
	});

	const sorted = useMemo(
		() => [...record.files].sort((left, right) => left.path.localeCompare(right.path)),
		[record.files],
	);
	const reversibleFiles = useMemo(() => sorted.filter((file) => file.reversible), [sorted]);
	const kept = useMemo(
		() => reversibleFiles.filter((file) => !revertedSet.has(file.path)),
		[reversibleFiles, revertedSet],
	);
	const commentCountByPath = useMemo(() => {
		const counts = new Map<string, number>();
		for (const comment of turnState.feedback.comments) {
			counts.set(comment.path, (counts.get(comment.path) ?? 0) + 1);
		}
		return counts;
	}, [turnState.feedback.comments]);

	const overflow = sorted.length > MAX_INLINE_FILES;
	const shown = overflow ? sorted.slice(0, MAX_INLINE_FILES - 1) : sorted;
	const remaining = sorted.length - shown.length;
	const revertedCount = revertedSet.size;
	const allReverted = reversibleFiles.length > 0 && kept.length === 0;

	const openReview = (path: string | null = null): void => {
		if (!sessionPath) return;
		openTurnReview({
			workspaceId: effectiveCwd,
			sessionPath,
			turnId: record.turnId,
			path,
		});
	};

	return (
		<div
			className="mt-2 rounded-xl border border-border/60 bg-card/50 px-2.5 py-2 text-[12px] transition-colors"
			data-turn-changes-card={record.turnId}
		>
			<div className="flex items-center gap-2 px-0.5">
				<button
					type="button"
					onClick={onToggleExpanded}
					aria-expanded={expanded}
					aria-label={t(expanded ? "turnReview.card.collapse" : "turnReview.card.expand")}
					className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
				>
					<span
						className={
							expanded
								? "icon-[solar--alt-arrow-down-linear] h-3.5 w-3.5"
								: "icon-[solar--alt-arrow-right-linear] h-3.5 w-3.5"
						}
						aria-hidden
					/>
				</button>

				<span className="icon-[solar--document-add-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />

				<button
					type="button"
					onClick={() => (readOnly ? onToggleExpanded() : openReview(null))}
					title={t("turnReview.card.openReview")}
					className="min-w-0 truncate text-left font-medium text-foreground hover:underline"
				>
					{t("turnReview.card.summary", { count: sorted.length })}
				</button>

				{revertedCount > 0 && (
					<span className="shrink-0 text-[11px] text-muted-foreground">
						{t("turnReview.card.revertedCount", { count: revertedCount })}
					</span>
				)}

				<span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[11px] font-medium tabular-nums">
					{record.additions > 0 && <span className="text-emerald-400">+{record.additions}</span>}
					{record.deletions > 0 && <span className="text-destructive">−{record.deletions}</span>}
				</span>

				{!expanded && !readOnly && sessionPath && (
					<Button
						type="button"
						variant="ghost"
						size="xs"
						onClick={() => openReview(null)}
						className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
					>
						{t("turnReview.card.review")}
					</Button>
				)}
			</div>

			{expanded && (
				<>
					<div className="mt-1.5 flex flex-col gap-0.5">
						{shown.map((file) => (
							<TurnFileRow
								key={file.path}
								file={file}
								reverted={revertedSet.has(file.path)}
								commentCount={commentCountByPath.get(file.path) ?? 0}
								busy={fileActions.busy}
								onOpen={() => openReview(file.path)}
								onToggle={
									readOnly || !sessionPath
										? undefined
										: () => fileActions.apply([file.path], revertedSet.has(file.path) ? "restore" : "revert")
								}
							/>
						))}
						{overflow && (
							<button
								type="button"
								onClick={() => openReview(null)}
								className="rounded-md px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground"
							>
								{t("turnReview.card.viewAll", { count: remaining })}
							</button>
						)}
					</div>

					{!readOnly && sessionPath && (
						<div className="mt-1.5 flex items-center gap-1 border-t border-border/40 pt-1.5">
							<Button type="button" variant="ghost" size="xs" onClick={() => openReview(null)}>
								<span className="icon-[solar--eye-linear] h-3.5 w-3.5" aria-hidden />
								{t("turnReview.card.review")}
							</Button>
							{reversibleFiles.length > 0 &&
								(allReverted ? (
									<Button
										type="button"
										variant="ghost"
										size="xs"
										disabled={fileActions.busy}
										onClick={() =>
											fileActions.apply(
												reversibleFiles.map((file) => file.path),
												"restore",
											)
										}
									>
										<span className="icon-[solar--forward-2-linear] h-3.5 w-3.5" aria-hidden />
										{t("turnReview.card.restoreAll")}
									</Button>
								) : (
									<Button
										type="button"
										variant="ghost"
										size="xs"
										disabled={fileActions.busy}
										onClick={() =>
											fileActions.apply(
												kept.map((file) => file.path),
												"revert",
											)
										}
									>
										<span className="icon-[solar--undo-left-round-linear] h-3.5 w-3.5" aria-hidden />
										{t("turnReview.card.revertAll")}
									</Button>
								))}
						</div>
					)}
				</>
			)}

			<TurnConflictDialog
				conflict={fileActions.conflict}
				onConfirm={fileActions.confirmConflict}
				onCancel={fileActions.cancelConflict}
			/>
		</div>
	);
}
