import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { useTranslation } from "react-i18next";
import type { PendingTurnConflict } from "../hooks/useSessionTurnReviewState";

const CONFLICT_PREVIEW_LIMIT = 5;

export function TurnConflictDialog({
	conflict,
	onConfirm,
	onCancel,
}: {
	readonly conflict: PendingTurnConflict | null;
	readonly onConfirm: () => void;
	readonly onCancel: () => void;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const edited = conflict?.edited ?? [];

	return (
		<Dialog open={conflict !== null} onOpenChange={(open) => !open && onCancel()}>
			<DialogContent className="max-w-md border border-border bg-popover text-popover-foreground shadow-lg">
				<DialogHeader>
					<DialogTitle className="text-[14px] font-medium">
						{t("turnReview.conflict.title", { count: edited.length })}
					</DialogTitle>
					<DialogDescription className="text-[12px] text-muted-foreground">
						{t(
							conflict?.direction === "restore"
								? "turnReview.conflict.restoreDescription"
								: "turnReview.conflict.revertDescription",
						)}
					</DialogDescription>
				</DialogHeader>
				<ul className="max-h-36 space-y-0.5 overflow-y-auto rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
					{edited.slice(0, CONFLICT_PREVIEW_LIMIT).map((path) => (
						<li key={path} className="truncate">
							{path}
						</li>
					))}
					{edited.length > CONFLICT_PREVIEW_LIMIT && (
						<li className="italic">
							{t("turnReview.conflict.more", { count: edited.length - CONFLICT_PREVIEW_LIMIT })}
						</li>
					)}
				</ul>
				<DialogFooter className="gap-2">
					<Button type="button" variant="outline" size="sm" onClick={onCancel}>
						{t("turnReview.conflict.cancel")}
					</Button>
					<Button type="button" variant="destructive" size="sm" onClick={onConfirm}>
						{t(
							conflict?.direction === "restore"
								? "turnReview.conflict.restoreConfirm"
								: "turnReview.conflict.revertConfirm",
						)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
