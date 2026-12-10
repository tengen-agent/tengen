import type { PluginOfficialApi } from "@tengen-agent/plugin-sdk";
import { CUSTOMIZABLE_SHORTCUT_ACTIONS } from "../../../../shared/shortcuts";

export function createOfficialShortcutsApi(
	assertOfficial: () => void,
	capabilitySessionId: string,
): PluginOfficialApi["shortcuts"] {
	const shortcuts = window.tengen.plugins.internalCapabilities.shortcuts;
	return {
		listAvailableActions: () => {
			assertOfficial();
			return CUSTOMIZABLE_SHORTCUT_ACTIONS.map((action) => ({
				id: action.id,
				defaultShortcut: action.defaultShortcut,
			}));
		},
		get: async () => {
			assertOfficial();
			return shortcuts.getSettings(capabilitySessionId);
		},
		setBinding: async (id, shortcut) => {
			assertOfficial();
			return shortcuts.setBinding(capabilitySessionId, id, shortcut);
		},
		resetBinding: async (id) => {
			assertOfficial();
			return shortcuts.resetBinding(capabilitySessionId, id);
		},
		resetAllBindings: async () => {
			assertOfficial();
			return shortcuts.resetAllBindings(capabilitySessionId);
		},
	};
}
