import { useActiveSessionTurnChanges } from "@domains/turn-review/hooks/useSessionTurnReviewState";
import { lazy } from "react";
import { useTranslation } from "react-i18next";
import type { ActivityTabDefinition } from "../registry/types";

const TurnReviewPanel = lazy(() =>
	import("@domains/turn-review/components/TurnReviewPanel").then((module) => ({
		default: module.TurnReviewPanel,
	})),
);

function TurnReviewActivityTab(): JSX.Element {
	return <TurnReviewPanel />;
}

export const turnReviewTabDefinition: ActivityTabDefinition = {
	id: "turn-review",
	order: 22,
	removable: true,
	source: "builtin",
	useMeta: () => {
		const { t } = useTranslation("chat");
		const { turns } = useActiveSessionTurnChanges();
		if (turns.length === 0) return null;
		const latest = turns[turns.length - 1];
		return {
			label: t("activityPanel.tabs.turnReview"),
			icon: "icon-[solar--document-add-linear]",
			badge: latest?.record.files.length || undefined,
		};
	},
	component: TurnReviewActivityTab,
};
