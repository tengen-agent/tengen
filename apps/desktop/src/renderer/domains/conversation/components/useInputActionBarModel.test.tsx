// @vitest-environment jsdom
import {
	type ActiveSession,
	activeSessionAtom,
	currentScenarioAtom,
	knowledgeBaseEnabledAtom,
	pluginInputActionsAtom,
	type RegisteredInputAction,
} from "@shared/store/atoms";
import { act, cleanup, renderHook } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_KNOWLEDGE_RETRIEVAL_ACTION_ID } from "../../../shared/lib/app-monitor-events";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../plugins/runtime/plugin-i18n", () => ({ usePluginTextResolver: () => (_id: string, text: string) => text }));

const { useInputActionBarModel } = await import("./useInputActionBarModel.js");
const store = getDefaultStore();

describe("useInputActionBarModel", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		store.set(activeSessionAtom, { runtimeId: "runtime-1", sessionPath: "" } as ActiveSession);
		store.set(currentScenarioAtom, "project");
		store.set(knowledgeBaseEnabledAtom, false);
		store.set(pluginInputActionsAtom, []);
	});
	afterEach(cleanup);

	it("keeps conversation modes out of the command-panel action bar and retains plugin actions", () => {
		const onToggle = vi.fn();
		const pluginAction: RegisteredInputAction = {
			pluginId: "image-gen",
			actionId: "image-gen:create",
			label: "图像生成",
			scope_use: ["project"],
			onToggle,
		};
		store.set(pluginInputActionsAtom, [pluginAction]);

		const { result } = renderHook(() => useInputActionBarModel());
		expect(result.current.builtins).toEqual([]);
		expect(result.current.items.map((item) => item.id)).toEqual(["image-gen:create"]);

		act(() => result.current.actions.toggleItem("image-gen:create"));
		expect(onToggle).toHaveBeenCalledWith(true);
		expect(result.current.items[0]?.active).toBe(true);
	});

	it("still exposes knowledge retrieval when the knowledge base is enabled", () => {
		store.set(knowledgeBaseEnabledAtom, true);
		const { result } = renderHook(() => useInputActionBarModel());
		expect(result.current.builtins.map((item) => item.id)).toEqual([BUILTIN_KNOWLEDGE_RETRIEVAL_ACTION_ID]);
	});
});
