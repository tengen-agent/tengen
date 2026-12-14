import { expect, it } from "vitest";
import plugin from "../src/index";

it("registers the open-in-app header action without host UI components", async () => {
	const actions = new Map<string, unknown>();
	const ui = {
		registerHeaderAction({ id, useAction }: { id: string; useAction: unknown }) {
			actions.set(id, useAction);
		},
	};
	const cleanup = await plugin.activate({ command: {}, ui } as unknown as Parameters<typeof plugin.activate>[0]);
	expect(actions.get("open-in-app")).toBeTypeOf("function");
	expect(cleanup).toBeTypeOf("function");
	if (typeof cleanup === "function") await cleanup();
});
