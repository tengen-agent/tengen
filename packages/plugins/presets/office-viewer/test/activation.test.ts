import { expect, it } from "vitest";
import plugin from "../src/index";

it("loads document, presentation, spreadsheet and PDF previews without claiming legacy Word files", async () => {
	const previews = new Map<string, unknown>();
	function registerFilePreview({ extensions, component }: { extensions: string[]; component: unknown }) {
		for (const extension of extensions) previews.set(extension, component);
	}
	await plugin.activate({ ui: { registerFilePreview } } as unknown as Parameters<typeof plugin.activate>[0]);
	for (const format of ["docx", "pptx", "xlsx", "pdf"]) expect(previews.get(format)).toBeTypeOf("function");
	expect(previews.has("doc")).toBe(false);
});
