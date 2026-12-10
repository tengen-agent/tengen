import type { ModuleFederation } from "@module-federation/enhanced/runtime";
import * as themeSdk from "@tengen-agent/theme-sdk";
import * as themeSdkPages from "@tengen-agent/theme-sdk/pages";
import * as themeSdkRouting from "@tengen-agent/theme-sdk/routing";
import * as themeSdkStorage from "@tengen-agent/theme-sdk/storage";
import * as themeSdkUsage from "@tengen-agent/theme-sdk/usage";
import * as themeUi from "@tengen-agent/theme-ui";
import * as themeUiAppShell from "@tengen-agent/theme-ui/app-shell";
import * as themeUiSidebar from "@tengen-agent/theme-ui/sidebar";
import * as tengenUi from "@tengen-agent/ui";
import * as MotionReact from "motion/react";
import * as React from "react";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import * as jsxRuntime from "react/jsx-runtime";
import * as ReactDom from "react-dom";
import * as desktopThemeAppShell from "../sdk/app-shell";
import * as desktopThemeSidebar from "../sdk/sidebar-primitives";

type ModuleFederationShared = Parameters<typeof ModuleFederation.prototype.initOptions>[0]["shared"];

const sharedModules = {
	"@tengen/desktop-theme-ui/app-shell": { module: desktopThemeAppShell, version: "0.1.0" },
	"@tengen/desktop-theme-ui/sidebar": { module: desktopThemeSidebar, version: "0.1.0" },
	"@tengen-agent/theme-sdk": { module: themeSdk, version: "0.1.0" },
	"@tengen-agent/theme-sdk/pages": { module: themeSdkPages, version: "0.1.0" },
	"@tengen-agent/theme-sdk/routing": { module: themeSdkRouting, version: "0.1.0" },
	"@tengen-agent/theme-sdk/storage": { module: themeSdkStorage, version: "0.1.0" },
	"@tengen-agent/theme-sdk/usage": { module: themeSdkUsage, version: "0.1.0" },
	"@tengen-agent/theme-ui": { module: themeUi, version: "0.1.0" },
	"@tengen-agent/theme-ui/app-shell": { module: themeUiAppShell, version: "0.1.0" },
	"@tengen-agent/theme-ui/sidebar": { module: themeUiSidebar, version: "0.1.0" },
	"@tengen-agent/ui": { module: tengenUi, version: "0.1.0" },
	"motion/react": { module: MotionReact, version: "12.23.12" },
	react: { module: React, version: React.version },
	"react-dom": { module: ReactDom, version: ReactDom.version },
	"react/jsx-runtime": { module: jsxRuntime, version: React.version },
	"react/jsx-dev-runtime": { module: jsxDevRuntime, version: React.version },
};

export function createThemeRuntimeShared(): NonNullable<ModuleFederationShared> {
	return Object.fromEntries(
		Object.entries(sharedModules).map(([name, shared]) => [
			name,
			{
				version: shared.version,
				lib: () => shared.module,
				shareConfig: { singleton: true, requiredVersion: false },
			},
		]),
	) as NonNullable<ModuleFederationShared>;
}
