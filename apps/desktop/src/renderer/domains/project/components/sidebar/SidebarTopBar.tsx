import { useTriggerUpdateCheck } from "@shared/hooks/useTriggerUpdateCheck";
import { aboutDialogOpenAtom } from "@shared/store/atoms";
import { SidebarTopBar as ThemeSidebarTopBar } from "@tengen-agent/theme-ui/sidebar/SidebarTopBar";
import { useSetAtom } from "jotai";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SidebarCommandMenuTrigger } from "./SidebarCommandMenuTrigger";

import { SidebarUpdateButton } from "./update/SidebarUpdateButton";

interface SidebarTopBarProps {
	className?: string;
	classNames?: {
		actions?: string;
		brand?: string;
		collapseButton?: string;
	};
	floating: boolean;
	onCollapse?: () => void;
}

/** Desktop adapter: 注入 i18n 文案并连接品牌菜单与全局更新/关于浮窗。 */
export function SidebarTopBar({ className, classNames, floating, onCollapse }: SidebarTopBarProps): JSX.Element {
	const { t } = useTranslation("project");
	const setAboutDialogOpen = useSetAtom(aboutDialogOpenAtom);
	const { canCheckUpdates, triggerUpdateCheck } = useTriggerUpdateCheck();

	const handleOpenAbout = useCallback(() => {
		setAboutDialogOpen(true);
	}, [setAboutDialogOpen]);

	return (
		<ThemeSidebarTopBar
			className={className}
			classNames={classNames}
			actions={
				<>
					<SidebarUpdateButton />
					<SidebarCommandMenuTrigger />
				</>
			}
			brandMenu={{
				aboutLabel: t("sidebar.brandMenu.about"),
				checkUpdatesLabel: t("sidebar.brandMenu.checkUpdates"),
				checkUpdatesDisabled: !canCheckUpdates,
				onOpenAbout: handleOpenAbout,
				onCheckUpdates: triggerUpdateCheck,
			}}
			floating={floating}
			labels={{
				hide: t("sidebar.hide"),
			}}
			onCollapse={onCollapse}
		/>
	);
}
