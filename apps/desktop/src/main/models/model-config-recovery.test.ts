import { readFile, rm, writeFile } from "node:fs/promises";
import { afterAll, expect, it, vi } from "vitest";
import { getModelsConfigPath, readModelsConfigSync, writeModelsConfig } from "./model-settings-service.js";

const dir = await vi.hoisted(async () => {
	const { mkdtemp } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	return mkdtemp(join(tmpdir(), "tengen-model-config-"));
});
vi.mock("@tengen/coding-agent/config", () => ({ getAgentDir: () => dir }));
afterAll(() => rm(dir, { recursive: true, force: true }));

it("isolates unreadable provider shapes without losing the original values on a sibling edit", async () => {
	const path = getModelsConfigPath();
	const malformed = { missing: null, broken: { models: "not a list" }, badModel: { models: [null] } };
	const valid = { models: [{ id: "ok" }], api: "openai-completions" };
	await writeFile(path, JSON.stringify({ providers: { ...malformed, working: valid } }));
	const config = readModelsConfigSync();
	expect(config.providers).toEqual({ working: valid });
	await writeModelsConfig({ ...config, defaultModel: "working/ok" });
	expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
		defaultModel: "working/ok",
		providers: { ...malformed, working: valid },
	});
	await writeModelsConfig({ providers: { broken: valid } });
	expect(readModelsConfigSync().providers).toEqual({ broken: valid });
});

it("refuses to overwrite an incomplete external edit", async () => {
	const path = getModelsConfigPath();
	const partial = '{"providers": {';
	await writeFile(path, partial);
	await expect(writeModelsConfig({ providers: {} })).rejects.toThrow("Cannot overwrite");
	expect(await readFile(path, "utf8")).toBe(partial);
});
