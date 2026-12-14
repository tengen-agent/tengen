import { Button } from "@shared/components/ui/button";
import type { CodemodeRun } from "@shared/conversation/codemode-runs";
import { Dialog } from "radix-ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { CodemodeRunArtwork, CodemodeRunStage } from "./CodemodeRunStage";

/** 行头由通用工具行负责；展开后直接显示脚本和结果，完整视图另含用量统计。 */
export function CodemodeEntryCard({ run, exportMode }: { run: CodemodeRun; exportMode: boolean }): JSX.Element {
	const [open, setOpen] = useState(false);
	const { t } = useTranslation("chat");
	return (
		<div className="grid min-w-0 gap-2">
			{!exportMode ? (
				<Dialog.Root open={open} onOpenChange={setOpen}>
					<Dialog.Trigger asChild>
						<Button variant="ghost" size="sm" className="justify-self-end text-xs">
							{t("codemodeView.openDetails")}
						</Button>
					</Dialog.Trigger>
					{open ? <CodemodeRunStage runs={[run]} /> : null}
				</Dialog.Root>
			) : null}
			<CodemodeRunArtwork run={run} />
		</div>
	);
}
