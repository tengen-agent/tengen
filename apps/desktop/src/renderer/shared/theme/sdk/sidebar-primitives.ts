import type { SidebarNavItemButton, SidebarNavigationProps } from "@tengen-agent/theme-ui/sidebar";
import type { ComponentType } from "react";

export type {
	NavIndicatorBounds,
	SidebarNavItem,
} from "@tengen-agent/theme-sdk/sidebar";
export type { SidebarNavItemButtonProps, SidebarNavigationProps } from "@tengen-agent/theme-ui/sidebar";
export { SidebarNavItemButton, SidebarNavigation } from "@tengen-agent/theme-ui/sidebar";

declare module "@tengen-agent/theme-sdk" {
	interface ThemeComponentRegistry {
		readonly "sidebar.navItem"?: typeof SidebarNavItemButton;
		readonly "sidebar.navigation"?: ComponentType<SidebarNavigationProps>;
	}
}
