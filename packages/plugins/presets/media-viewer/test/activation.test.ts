import { expect, it } from "vitest";
import plugin from "../src/index";
import { getRegisterShortcutScope } from "../src/plugin-ui";

it("registers media previews and releases the host shortcut scope on deactivation", async () => {
	const previews = new Map<string, unknown>();
	function registerFilePreview({ extensions, component }: { extensions: string[]; component: unknown }) {
		for (const extension of extensions) previews.set(extension, component);
	}
	await plugin.activate({ ui: { registerFilePreview } } as unknown as Parameters<typeof plugin.activate>[0]);
	try {
		for (const extension of ["png", "mp3", "mp4", "webm"]) expect(previews.get(extension)).toBeTypeOf("function");
		expect(getRegisterShortcutScope()).toBeTypeOf("function");
	} finally {
		await plugin.deactivate?.();
	}
	expect(getRegisterShortcutScope()).toBeNull();
});
