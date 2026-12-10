import type { DiffLineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { Button } from "@shared/components/ui/button";
import {
	sendMessageFnRef,
	setActivityPanelWidthAtom,
	turnReviewSelectionAtom,
} from "@shared/store/atoms";
import { showToast } from "@shared/store/toast-atoms";
import { FilePreview } from "@tengen-agent/theme-ui/file-preview/host-file-preview";
import { SegmentedControl } from "@tengen-agent/theme-ui/shared";
import type { TurnFileChangeItem } from "@tengen/runtime-core";
import { useAtom, useSetAtom } from "jotai";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnFileDiffResult, TurnReviewComment, TurnReviewSide } from "../../../../shared/turn-changes";
import {
	useActiveSessionTurnChanges,
	useTurnFileActions,
	useTurnReviewFeedbackActions,
	useTurnReviewState,
} from "../hooks/useSessionTurnReviewState";
import { buildTurnReviewPrompt, excerptFromPatch } from "../services/review-prompt";
import type { SessionTurnChangesEntry } from "../services/session-turn-changes";
import { TurnConflictDialog } from "./TurnConflictDialog";
import { TurnFileRow } from "./TurnFileRow";
import { TurnPatchView } from "./TurnPatchView";

const DIFF_MIN_WIDTH = 560;
const LIST_DEFAULT_WIDTH = 260;
const DIFF_STYLE_STORAGE_KEY = "tengen-turn-review-diff-style";

interface CommentRange {
	readonly side: TurnReviewSide;
	readonly start: number;
	readonly end: number;
}

type AnnotationData =
	| { readonly kind: "comment"; readonly comment: TurnReviewComment }
	| { readonly kind: "draft"; readonly range: CommentRange };

function toCommentRange(range: SelectedLineRange): CommentRange {
	return {
		side: range.side ?? range.endSide ?? "additions",
		start: Math.min(range.start, range.end),
		end: Math.max(range.start, range.end),
	};
}

function basename(path: string): string {
	const index = path.lastIndexOf("/");
	return index < 0 ? path : path.slice(index + 1);
}

function decodeBase64Bytes(encoded: string): Uint8Array {
	const binary = atob(encoded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

type BinaryPreviewSide = "after" | "before";

function TurnBinaryPreview({
	name,
	beforeBase64,
	afterBase64,
}: {
	readonly name: string;
	readonly beforeBase64?: string;
	readonly afterBase64?: string;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const sides = useMemo<readonly BinaryPreviewSide[]>(
		() =>
			(["after", "before"] as const).filter((side) =>
				side === "after" ? afterBase64 !== undefined : beforeBase64 !== undefined,
			),
		[afterBase64, beforeBase64],
	);
	const [picked, setPicked] = useState<BinaryPreviewSide>("after");
	const side = sides.includes(picked) ? picked : (sides[0] ?? "after");
	const data = useMemo(() => {
		const raw = side === "after" ? afterBase64 : beforeBase64;
		return raw !== undefined ? decodeBase64Bytes(raw) : null;
	}, [afterBase64, beforeBase64, side]);
	const items = useMemo(
		() =>
			sides.map((key) => ({
				key,
				label: t(key === "after" ? "turnReview.panel.binaryAfter" : "turnReview.panel.binaryBefore"),
			})),
		[sides, t],
	);

	if (!data) {
		return <div className="px-3 py-2 text-[12px] text-muted-foreground">{t("turnReview.panel.binaryDiff")}</div>;
	}

	return (
		<div className="flex h-full min-h-[360px] flex-col">
			{sides.length > 1 && (
				<div className="flex shrink-0 px-2.5 pt-2 pb-1.5">
					<SegmentedControl items={items} value={side} onChange={setPicked} />
				</div>
			)}
			<FilePreview key={side} name={name} data={data} className="min-h-0 flex-1" />
		</div>
	);
}

function CommentCard({
	comment,
	onRemove,
}: {
	readonly comment: TurnReviewComment;
	readonly onRemove: () => void;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const rangeText =
		comment.start === comment.end
			? t("turnReview.comment.singleLine", { line: comment.start })
			: t("turnReview.comment.lineRange", { start: comment.start, end: comment.end });
	const label = comment.side === "deletions" ? `${rangeText}${t("turnReview.comment.removedSide")}` : rangeText;

	return (
		<div className="mx-3 my-1.5 rounded-lg border border-border/70 bg-card/80 px-2.5 py-2 text-[12px] text-foreground">
			<div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
				<span>{label}</span>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					onClick={onRemove}
					title={t("turnReview.comment.remove")}
					aria-label={t("turnReview.comment.remove")}
					className="h-5 w-5 text-muted-foreground hover:text-destructive"
				>
					<span className="icon-[solar--trash-bin-minimalistic-linear] h-3.5 w-3.5" aria-hidden />
				</Button>
			</div>
			<p className="mt-1 whitespace-pre-wrap leading-relaxed text-foreground">{comment.body}</p>
		</div>
	);
}

function CommentComposer({
	range,
	onSubmit,
	onCancel,
}: {
	readonly range: CommentRange;
	readonly onSubmit: (body: string) => void;
	readonly onCancel: () => void;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const [body, setBody] = useState("");
	const rangeText =
		range.start === range.end
			? t("turnReview.comment.singleLine", { line: range.start })
			: t("turnReview.comment.lineRange", { start: range.start, end: range.end });
	const label = range.side === "deletions" ? `${rangeText}${t("turnReview.comment.removedSide")}` : rangeText;

	const submit = (): void => {
		const trimmed = body.trim();
		if (trimmed.length === 0) return;
		onSubmit(trimmed);
	};

	return (
		<div className="mx-3 my-1.5 rounded-lg border border-primary/40 bg-card px-2.5 py-2 text-[12px]">
			<div className="text-[11px] font-medium text-muted-foreground">{label}</div>
			<textarea
				value={body}
				onChange={(event) => setBody(event.target.value)}
				onKeyDown={(event) => {
					if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
						event.preventDefault();
						submit();
					} else if (event.key === "Escape") {
						event.preventDefault();
						onCancel();
					}
				}}
				rows={2}
				placeholder={t("turnReview.comment.placeholder")}
				className="mt-1.5 w-full resize-y rounded-md border border-border/60 bg-background px-2 py-1.5 text-[12px] text-foreground outline-none focus:border-primary/50"
			/>
			<div className="mt-1.5 flex items-center justify-end gap-1.5">
				<Button type="button" variant="ghost" size="xs" onClick={onCancel}>
					{t("turnReview.comment.cancel")}
				</Button>
				<Button type="button" variant="default" size="xs" disabled={body.trim().length === 0} onClick={submit}>
					{t("turnReview.comment.add")}
				</Button>
			</div>
		</div>
	);
}

function ReviewDiffPane({
	sessionPath,
	turnId,
	file,
	reverted,
	comments,
	busy,
	onToggle,
	onAddComment,
	onRemoveComment,
}: {
	readonly sessionPath: string;
	readonly turnId: string;
	readonly file: TurnFileChangeItem;
	readonly reverted: boolean;
	readonly comments: readonly TurnReviewComment[];
	readonly busy: boolean;
	readonly onToggle: () => void;
	readonly onAddComment: (comment: Omit<TurnReviewComment, "id">) => void;
	readonly onRemoveComment: (id: string) => void;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const [diffStyle, setDiffStyle] = useState<"unified" | "split">(() =>
		typeof localStorage !== "undefined" && localStorage.getItem(DIFF_STYLE_STORAGE_KEY) === "split"
			? "split"
			: "unified",
	);
	const [result, setResult] = useState<TurnFileDiffResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [draft, setDraft] = useState<CommentRange | null>(null);

	useEffect(() => {
		let alive = true;
		setResult(null);
		setError(null);
		setDraft(null);
		window.tengen.turnChanges
			.getFileDiff({ sessionPath, turnId, path: file.path, item: file })
			.then((res) => {
				if (alive) setResult(res);
			})
			.catch((err: unknown) => {
				if (alive) setError(err instanceof Error ? err.message : String(err));
			});
		return () => {
			alive = false;
		};
	}, [file, sessionPath, turnId]);

	const patch = result?.status === "ok" ? result.patch : null;

	const annotations = useMemo<DiffLineAnnotation<AnnotationData>[]>(() => {
		const out: DiffLineAnnotation<AnnotationData>[] = comments.map((comment) => ({
			side: comment.side,
			lineNumber: comment.end,
			metadata: { kind: "comment", comment },
		}));
		if (draft) {
			out.push({ side: draft.side, lineNumber: draft.end, metadata: { kind: "draft", range: draft } });
		}
		return out;
	}, [comments, draft]);

	const onCommentRange = useCallback((range: SelectedLineRange) => setDraft(toCommentRange(range)), []);

	const renderAnnotation = useCallback(
		(annotation: DiffLineAnnotation<AnnotationData>) => {
			const data = annotation.metadata;
			if (data.kind === "comment") {
				return <CommentCard comment={data.comment} onRemove={() => onRemoveComment(data.comment.id)} />;
			}
			return (
				<CommentComposer
					range={data.range}
					onCancel={() => setDraft(null)}
					onSubmit={(body) => {
						onAddComment({
							path: file.path,
							side: data.range.side,
							start: data.range.start,
							end: data.range.end,
							body,
							excerpt: patch ? excerptFromPatch(patch, data.range.side, data.range.start, data.range.end) : [],
						});
						setDraft(null);
					}}
				/>
			);
		},
		[file.path, onAddComment, onRemoveComment, patch],
	);

	return (
		<div className="mb-2 ml-1 mr-2 mt-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/60 bg-background">
			<div className="flex shrink-0 items-center gap-2 border-b border-border/40 px-2.5 py-1.5">
				<div className="flex min-w-0 flex-1 flex-col">
					<div className="flex items-center gap-1.5">
						<span
							className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-semibold ${
								file.status === "A"
									? "bg-emerald-500/15 text-emerald-400"
									: "bg-amber-500/15 text-amber-400"
							}`}
						>
							{file.status}
						</span>
						<span className="truncate text-[12px] font-medium text-foreground" title={file.path}>
							{basename(file.path)}
						</span>
					</div>
					<span className="truncate font-mono text-[11px] text-muted-foreground" title={file.path}>
						{file.path}
					</span>
				</div>

				{file.reversible && (
					<Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onToggle}>
						<span
							className={
								reverted
									? "icon-[solar--forward-2-linear] h-3.5 w-3.5"
									: "icon-[solar--undo-left-round-linear] h-3.5 w-3.5"
							}
							aria-hidden
						/>
						{t(reverted ? "turnReview.panel.restoreFile" : "turnReview.panel.revertFile")}
					</Button>
				)}

				{!file.binary && (
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						onClick={() => {
							const next = diffStyle === "unified" ? "split" : "unified";
							setDiffStyle(next);
							try {
								localStorage.setItem(DIFF_STYLE_STORAGE_KEY, next);
							} catch {}
						}}
						title={t(diffStyle === "unified" ? "turnReview.panel.switchToSplit" : "turnReview.panel.switchToUnified")}
						aria-label={t(diffStyle === "unified" ? "turnReview.panel.switchToSplit" : "turnReview.panel.switchToUnified")}
					>
						<span
							className={
								diffStyle === "unified"
									? "icon-[solar--sidebar-minimalistic-linear] h-3.5 w-3.5"
									: "icon-[solar--document-text-linear] h-3.5 w-3.5"
							}
							aria-hidden
						/>
					</Button>
				)}
			</div>

			{reverted ? (
				<div className="mx-2.5 mt-1.5 rounded-lg bg-muted/60 px-2.5 py-1 text-[11px] text-muted-foreground">
					{t("turnReview.panel.revertedBanner")}
				</div>
			) : (
				!file.binary &&
				!file.oversized && (
					<div className="px-2.5 pt-1 text-[11px] text-muted-foreground/70">{t("turnReview.panel.commentHint")}</div>
				)
			)}

			<div className="min-h-0 flex-1 overflow-hidden">
				{error && <div className="px-3 py-2 text-[12px] text-destructive">{error}</div>}
				{!error && result === null && (
					<div className="px-3 py-2 text-[12px] text-muted-foreground">{t("turnReview.panel.loadingDiff")}</div>
				)}
				{!error && result?.status === "binary" && (
					<TurnBinaryPreview
						name={basename(file.path)}
						beforeBase64={result.beforeBase64}
						afterBase64={result.afterBase64}
					/>
				)}
				{!error && result?.status === "oversized" && (
					<div className="px-3 py-2 text-[12px] text-muted-foreground">{t("turnReview.panel.oversizedDiff")}</div>
				)}
				{!error && (result?.status === "missing-snapshot" || result?.status === "not-found") && (
					<div className="px-3 py-2 text-[12px] text-muted-foreground">{t("turnReview.panel.missingSnapshot")}</div>
				)}
				{!error &&
					patch !== null &&
					(patch.trim().length === 0 ? (
						<div className="px-3 py-2 text-[12px] text-muted-foreground">{t("turnReview.panel.emptyDiff")}</div>
					) : (
						<TurnPatchView<AnnotationData>
							patch={patch}
							diffStyle={diffStyle}
							annotations={annotations}
							renderAnnotation={renderAnnotation}
							onCommentRange={file.binary || file.oversized ? undefined : onCommentRange}
						/>
					))}
			</div>
		</div>
	);
}

function ActiveTurnReviewContent({
	sessionPath,
	cwd,
	turns,
	selected,
	focusPath,
	onSelectTurn,
	onFocusPath,
}: {
	readonly sessionPath: string;
	readonly cwd: string | null;
	readonly turns: readonly SessionTurnChangesEntry[];
	readonly selected: SessionTurnChangesEntry;
	readonly focusPath: string | null;
	readonly onSelectTurn: (turnId: string) => void;
	readonly onFocusPath: (path: string) => void;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const setPanelWidth = useSetAtom(setActivityPanelWidthAtom);
	const turnState = useTurnReviewState(sessionPath, selected.turnId);
	const revertedSet = useMemo(() => new Set(turnState.revertedPaths), [turnState.revertedPaths]);
	const feedbackActions = useTurnReviewFeedbackActions(sessionPath, selected.turnId);
	const fileActions = useTurnFileActions({
		sessionPath,
		cwd: cwd ?? selected.record.cwd,
		turnId: selected.turnId,
		items: selected.record.files,
	});
	const [containerWidth, setContainerWidth] = useState(0);
	const [sending, setSending] = useState(false);

	const observerRef = useRef<ResizeObserver | null>(null);
	const measureRef = useCallback((el: HTMLDivElement | null) => {
		observerRef.current?.disconnect();
		observerRef.current = null;
		if (!el) return;
		setContainerWidth(el.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((items) => {
			for (const item of items) setContainerWidth(item.contentRect.width);
		});
		observer.observe(el);
		observerRef.current = observer;
	}, []);
	useEffect(() => () => observerRef.current?.disconnect(), []);

	const wide = containerWidth >= DIFF_MIN_WIDTH;
	const sorted = useMemo(
		() => [...selected.record.files].sort((left, right) => left.path.localeCompare(right.path)),
		[selected.record.files],
	);
	const activeFile = sorted.find((file) => file.path === focusPath) ?? (wide ? sorted[0] : undefined);
	const reversibleFiles = useMemo(() => sorted.filter((file) => file.reversible), [sorted]);
	const kept = useMemo(
		() => reversibleFiles.filter((file) => !revertedSet.has(file.path)),
		[reversibleFiles, revertedSet],
	);
	const commentCountByPath = useMemo(() => {
		const counts = new Map<string, number>();
		for (const comment of feedbackActions.feedback.comments) {
			counts.set(comment.path, (counts.get(comment.path) ?? 0) + 1);
		}
		return counts;
	}, [feedbackActions.feedback.comments]);

	const openFile = (path: string): void => {
		onFocusPath(path);
		if (!wide) setPanelWidth("max");
	};

	const hasFeedback =
		feedbackActions.feedback.note.trim().length > 0 || feedbackActions.feedback.comments.length > 0;

	const sendFeedback = useCallback(async (): Promise<void> => {
		if (sending) return;
		const prompt = buildTurnReviewPrompt({
			files: sorted,
			revertedPaths: revertedSet,
			comments: feedbackActions.feedback.comments,
			note: feedbackActions.feedback.note,
			labels: {
				intro: t("turnReview.prompt.intro"),
				singleLine: (line) => t("turnReview.prompt.line", { line }),
				lineRange: (start, end) => t("turnReview.prompt.lines", { start, end }),
				removedSuffix: t("turnReview.prompt.removed"),
				revertedFiles: (files) => t("turnReview.prompt.reverted", { files }),
			},
		});
		if (!prompt) return;
		const send = sendMessageFnRef.current;
		if (!send) {
			showToast({ variant: "error", message: t("turnReview.panel.sendFailed") });
			return;
		}
		setSending(true);
		try {
			const res = await send(prompt, { source: "plugin" });
			if (res && res.status === "failed") {
				throw new Error(res.error?.message ?? "send failed");
			}
			feedbackActions.clearFeedback();
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			showToast({ variant: "error", message: `${t("turnReview.panel.sendFailed")}: ${detail}` });
		} finally {
			setSending(false);
		}
	}, [feedbackActions, revertedSet, sending, sorted, t]);

	const onNoteKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
		if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
			event.preventDefault();
			void sendFeedback();
		}
	};

	const activeFileComments = useMemo(
		() =>
			activeFile
				? feedbackActions.feedback.comments.filter((comment) => comment.path === activeFile.path)
				: [],
		[activeFile, feedbackActions.feedback.comments],
	);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/40 px-3">
				{turns.length > 1 ? (
					<select
						aria-label={t("activityPanel.tabs.turnReview")}
						value={selected.turnId}
						onChange={(event) => onSelectTurn(event.target.value)}
						className="h-7 max-w-[190px] truncate rounded-md border border-border/60 bg-background px-2 text-[12px] font-medium text-foreground outline-none focus:border-primary/50"
					>
						{[...turns].reverse().map((entry) => (
							<option key={entry.turnId} value={entry.turnId}>
								{t("turnReview.panel.turnOption", {
									index: entry.turnIndex,
									count: entry.record.files.length,
								})}
								{entry.isLatest ? ` (${t("turnReview.panel.latestTag")})` : ""}
							</option>
						))}
					</select>
				) : (
					<span className="min-w-0 truncate text-[12px] font-medium text-foreground">
						{t("turnReview.panel.title", { count: sorted.length })}
					</span>
				)}

				<span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] font-medium tabular-nums">
					{selected.record.additions > 0 && <span className="text-emerald-400">+{selected.record.additions}</span>}
					{selected.record.deletions > 0 && <span className="text-destructive">−{selected.record.deletions}</span>}
				</span>

				<div className="ml-auto flex shrink-0 items-center">
					{reversibleFiles.length > 0 &&
						(kept.length > 0 ? (
							<Button
								type="button"
								size="xs"
								variant="ghost"
								disabled={fileActions.busy}
								onClick={() =>
									fileActions.apply(
										kept.map((file) => file.path),
										"revert",
									)
								}
							>
								<span className="icon-[solar--undo-left-round-linear] h-3.5 w-3.5" aria-hidden />
								{t("turnReview.panel.revertAll")}
							</Button>
						) : (
							<Button
								type="button"
								size="xs"
								variant="ghost"
								disabled={fileActions.busy}
								onClick={() =>
									fileActions.apply(
										reversibleFiles.map((file) => file.path),
										"restore",
									)
								}
							>
								<span className="icon-[solar--forward-2-linear] h-3.5 w-3.5" aria-hidden />
								{t("turnReview.panel.restoreAll")}
							</Button>
						))}
				</div>
			</div>

			<div ref={measureRef} className="flex min-h-0 flex-1 overflow-hidden">
				<div
					className={
						wide
							? "flex min-h-0 shrink-0 flex-col overflow-hidden border-r border-border/40"
							: "flex min-h-0 flex-1 flex-col overflow-hidden"
					}
					style={wide ? { width: LIST_DEFAULT_WIDTH } : undefined}
				>
					<div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
						{sorted.map((file) => (
							<TurnFileRow
								key={file.path}
								file={file}
								reverted={revertedSet.has(file.path)}
								active={wide && activeFile?.path === file.path}
								commentCount={commentCountByPath.get(file.path) ?? 0}
								busy={fileActions.busy}
								onOpen={() => openFile(file.path)}
								onToggle={() =>
									fileActions.apply([file.path], revertedSet.has(file.path) ? "restore" : "revert")
								}
							/>
						))}
					</div>

					<div className="shrink-0 border-t border-border/40 px-2 pb-2 pt-1.5">
						<div className="overflow-hidden rounded-lg border border-border/70 bg-background focus-within:ring-1 focus-within:ring-ring/40">
							<div className="flex items-center gap-2 px-2.5 pt-1.5 text-[11px] font-medium text-muted-foreground">
								<span className="truncate">{t("turnReview.panel.feedbackTitle")}</span>
								{feedbackActions.feedback.comments.length > 0 && (
									<span className="ml-auto flex shrink-0 items-center gap-1 text-primary">
										<span className="icon-[solar--chat-line-linear] h-3 w-3" aria-hidden />
										{t("turnReview.panel.commentCount", {
											count: feedbackActions.feedback.comments.length,
										})}
									</span>
								)}
							</div>
							<textarea
								value={feedbackActions.feedback.note}
								onChange={(event) => feedbackActions.setNote(event.target.value)}
								onKeyDown={onNoteKeyDown}
								rows={3}
								aria-label={t("turnReview.panel.feedbackTitle")}
								placeholder={t("turnReview.panel.notePlaceholder")}
								className="block max-h-44 min-h-[60px] w-full resize-y bg-transparent px-2.5 py-1.5 text-[12px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/50"
							/>
						</div>
						<Button
							type="button"
							size="sm"
							variant="default"
							className="mt-1.5 w-full"
							disabled={!hasFeedback || sending}
							onClick={() => void sendFeedback()}
						>
							<span className="icon-[solar--plain-linear] h-3.5 w-3.5" aria-hidden />
							{sending ? t("turnReview.panel.sending") : t("turnReview.panel.send")}
						</Button>
					</div>
				</div>

				{wide &&
					(activeFile ? (
						<ReviewDiffPane
							sessionPath={sessionPath}
							turnId={selected.turnId}
							file={activeFile}
							reverted={revertedSet.has(activeFile.path)}
							comments={activeFileComments}
							busy={fileActions.busy}
							onToggle={() =>
								fileActions.apply([activeFile.path], revertedSet.has(activeFile.path) ? "restore" : "revert")
							}
							onAddComment={feedbackActions.addComment}
							onRemoveComment={feedbackActions.removeComment}
						/>
					) : (
						<div className="m-2 flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-border/60 bg-background text-muted-foreground">
							<span className="icon-[solar--document-linear] h-6 w-6 opacity-50" aria-hidden />
							<span className="text-[12px]">{t("turnReview.panel.selectPrompt")}</span>
						</div>
					))}
			</div>

			<TurnConflictDialog
				conflict={fileActions.conflict}
				onConfirm={fileActions.confirmConflict}
				onCancel={fileActions.cancelConflict}
			/>
		</div>
	);
}

/** Native activity panel view showing per-turn structured file changes for the active conversation. */
export function TurnReviewPanel(): JSX.Element {
	const { t } = useTranslation("chat");
	const { sessionPath, cwd, turns, byTurnId } = useActiveSessionTurnChanges();
	const [selection, setSelection] = useAtom(turnReviewSelectionAtom);

	const selected = useMemo(() => {
		if (turns.length === 0) return null;
		if (selection && selection.sessionPath === sessionPath) {
			const matched = byTurnId.get(selection.turnId);
			if (matched) return matched;
		}
		return turns[turns.length - 1] ?? null;
	}, [byTurnId, selection, sessionPath, turns]);

	if (!sessionPath || !selected) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-[12px] text-muted-foreground">
				<span className="icon-[solar--document-add-linear] h-6 w-6 opacity-50" aria-hidden />
				<span>{t("turnReview.panel.empty")}</span>
			</div>
		);
	}

	const focusPath = selection && selection.sessionPath === sessionPath && selection.turnId === selected.turnId
		? selection.path
		: null;

	return (
		<ActiveTurnReviewContent
			sessionPath={sessionPath}
			cwd={cwd}
			turns={turns}
			selected={selected}
			focusPath={focusPath}
			onSelectTurn={(turnId) => setSelection({ sessionPath, turnId, path: null })}
			onFocusPath={(path) => setSelection({ sessionPath, turnId: selected.turnId, path })}
		/>
	);
}
