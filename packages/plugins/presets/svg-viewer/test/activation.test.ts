import { expect, it } from "vitest";
import plugin from "../src/index";

it("loads the SVG preview entry and registers only SVG files", async () => {
	const previews = new Map<string, unknown>();
	function registerFilePreview({ extensions, component }: { extensions: string[]; component: unknown }) {
		for (const extension of extensions) previews.set(extension, component);
	}
	await plugin.activate({ ui: { registerFilePreview } } as unknown as Parameters<typeof plugin.activate>[0]);
	expect([...previews.keys()]).toEqual(["svg"]);
	expect(previews.get("svg")).toBeTypeOf("function");
});
