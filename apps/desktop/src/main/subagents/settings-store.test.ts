import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultSubagentSettings } from "@tengen/coding-agent/session-extensions";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSubagentSettings, saveSubagentSettings } from "./settings-store.js";

let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(process.cwd(), ".subagent-settings-"));
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

describe("desktop subagent settings", () => {
	it("uses defaults only for missing files, writes the chosen directory and never mixes profiles", async () => {
		const isolated = join(directory, "isolated");
		const defaults = readSubagentSettings(isolated);
		expect(defaults).toEqual(defaultSubagentSettings());
		await expect(readFile(join(isolated, "subagents.json"))).rejects.toMatchObject({ code: "ENOENT" });
		const settings = await saveSubagentSettings(isolated, 0, {
			...defaults,
			maxConcurrent: 6,
			overrides: { reviewer: { instructions: "  Review only  " } },
		});
		expect(settings).toMatchObject({
			revision: 1,
			maxConcurrent: 6,
			overrides: { reviewer: { instructions: "Review only" } },
		});
		expect(readSubagentSettings(isolated)).toEqual(settings);
		expect(readSubagentSettings(directory)).toEqual(defaults);
	});

	it("rejects the second concurrent writer, allows a retry, and rejects a forged draft revision", async () => {
		const initial = readSubagentSettings(directory);
		const first = saveSubagentSettings(directory, 0, { ...initial, maxConcurrent: 1 });
		const stale = saveSubagentSettings(directory, 0, { ...initial, maxConcurrent: 4 });
		await expect(stale).rejects.toThrow("SUBAGENT_CONFIG_CONFLICT");
		const saved = await first;
		expect(readSubagentSettings(directory)).toEqual(saved);
		await expect(saveSubagentSettings(directory, 1, initial)).rejects.toThrow("SUBAGENT_CONFIG_CONFLICT");
		await expect(saveSubagentSettings(directory, 1, { ...saved, maxConcurrent: 5 })).resolves.toMatchObject({
			revision: 2,
			maxConcurrent: 5,
		});
	});

	it.each(["{invalid private-data", "null", JSON.stringify({ ...defaultSubagentSettings(), schemaVersion: 2 })])(
		"does not fall back or overwrite unreadable or newer settings (#%#)",
		async (raw) => {
			const path = join(directory, "subagents.json");
			await writeFile(path, raw);
			expect(() => readSubagentSettings(directory)).toThrow(/^SUBAGENT_CONFIG_UNREADABLE$/);
			await expect(saveSubagentSettings(directory, 0, defaultSubagentSettings())).rejects.toThrow(
				/^SUBAGENT_CONFIG_UNREADABLE$/,
			);
			expect(await readFile(path, "utf8")).toBe(raw);
		},
	);

	it("rejects invalid configuration without leaking input or changing storage", async () => {
		const initial = readSubagentSettings(directory);
		await expect(
			saveSubagentSettings(directory, 0, { ...initial, maxConcurrent: 0, secret: "private" }),
		).rejects.toThrow(/^SUBAGENT_CONFIG_INVALID$/);
		expect(readSubagentSettings(directory)).toEqual(initial);
	});
});
