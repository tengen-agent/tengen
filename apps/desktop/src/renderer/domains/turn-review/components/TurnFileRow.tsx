import { Button } from "@shared/components/ui/button";
import type { TurnFileChangeItem } from "@tengen/runtime-core";
import { useTranslation } from "react-i18next";

function splitPath(path: string): { readonly name: string; readonly dir: string } {
	const index = path.lastIndexOf("/");
	if (index < 0) return { name: path, dir: "" };
	return { name: path.slice(index + 1), dir: path.slice(0, index + 1) };
}

export function TurnFileRow({
	file,
	reverted,
	active = false,
	commentCount = 0,
	busy = false,
	onOpen,
	onToggle,
}: {
	readonly file: TurnFileChangeItem;
	readonly reverted: boolean;
	readonly active?: boolean;
	readonly commentCount?: number;
	readonly busy?: boolean;
	readonly onOpen: () => void;
	readonly onToggle?: () => void;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const { name, dir } = splitPath(file.path);

	return (
		<div
			className={`group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] transition-colors ${
				active
					? "bg-primary/10 text-foreground ring-1 ring-inset ring-primary/30"
					: "text-foreground hover:bg-accent/50"
			}`}
		>
			<button
				type="button"
				onClick={onOpen}
				title={file.path}
				className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
			>
				<span
					className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-semibold ${
						file.status === "A"
							? "bg-emerald-500/15 text-emerald-400"
							: "bg-amber-500/15 text-amber-400"
					}`}
				>
					{file.status}
				</span>
				<span className={`truncate font-medium ${reverted ? "text-muted-foreground line-through" : "text-foreground"}`}>
					{name}
				</span>
				{dir && <span className="min-w-0 truncate text-[11px] text-muted-foreground/70">{dir}</span>}
				{commentCount > 0 && (
					<span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
						<span className="icon-[solar--chat-line-linear] h-3 w-3" aria-hidden />
						{commentCount}
					</span>
				)}
			</button>

			<span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
				{file.oversized ? (
					<span className="text-muted-foreground">{t("turnReview.file.oversized")}</span>
				) : file.binary ? (
					<span className="text-muted-foreground">{t("turnReview.file.binary")}</span>
				) : (
					<>
						{file.additions > 0 && <span className="text-emerald-400">+{file.additions}</span>}
						{file.deletions > 0 && <span className="text-destructive">−{file.deletions}</span>}
					</>
				)}
			</span>

			{onToggle && file.reversible && (
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					disabled={busy}
					onClick={(event) => {
						event.stopPropagation();
						onToggle();
					}}
					title={t(reverted ? "turnReview.file.restore" : "turnReview.file.revert")}
					aria-label={t(reverted ? "turnReview.file.restore" : "turnReview.file.revert")}
					className="h-5 w-5 shrink-0 text-muted-foreground opacity-70 hover:text-foreground hover:opacity-100"
				>
					<span
						className={
							reverted
								? "icon-[solar--forward-2-linear] h-3.5 w-3.5"
								: "icon-[solar--undo-left-round-linear] h-3.5 w-3.5"
						}
						aria-hidden
					/>
				</Button>
			)}
		</div>
	);
}
