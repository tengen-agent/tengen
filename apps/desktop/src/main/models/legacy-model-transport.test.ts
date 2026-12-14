import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ dir: "", warnings: [] as string[] }));
vi.mock("@tengen/coding-agent/config", () => ({ getAgentDir: () => state.dir }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: (message: string) => state.warnings.push(message) }) }));

import { migrateDesktopModelTransport } from "./legacy-model-transport.js";

function write(name: string, value: unknown) {
	writeFileSync(join(state.dir, name), JSON.stringify(value));
}
function read(name: string) {
	return JSON.parse(readFileSync(join(state.dir, name), "utf8"));
}

beforeEach(() => {
	state.dir = mkdtempSync(join(process.cwd(), ".transport-test-"));
	state.warnings.length = 0;
});
afterEach(() => rmSync(state.dir, { recursive: true, force: true }));

describe("Desktop legacy transport migration", () => {
	it("moves only an explicit preference once, preserving credentials and managed endpoints", () => {
		write("settings.json", { transport: "websocket", theme: "dark" });
		const base = { api: "openai-responses", credentialRef: "ref" };
		const providers = {
			a: base,
			b: { ...base, transportPreference: "sse" },
			c: { ...base, source: "magpie" },
			d: { api: "anthropic-messages" },
		};
		write("models.json", { providers, defaultModel: "a/gpt" });
		migrateDesktopModelTransport();
		expect(read("settings.json")).toEqual({ theme: "dark" });
		expect(read("models.json")).toEqual({
			providers: { ...providers, a: { ...base, transportPreference: "prefer-websocket" } },
			defaultModel: "a/gpt",
		});
		write("models.json", { providers });
		migrateDesktopModelTransport();
		expect(read("models.json")).toEqual({ providers });
	});

	it("keeps the legacy preference if the endpoint file cannot be parsed, then retries", () => {
		write("settings.json", { websockets: false });
		writeFileSync(join(state.dir, "models.json"), "{broken");
		migrateDesktopModelTransport();
		expect(read("settings.json")).toEqual({ websockets: false });
		expect(readFileSync(join(state.dir, "models.json"), "utf8")).toBe("{broken");
		expect(state.warnings).toEqual(["传输偏好迁移失败，保留旧设置供重试"]);
		write("models.json", { providers: { a: { api: "openai-responses" } } });
		migrateDesktopModelTransport();
		expect(read("models.json").providers.a.transportPreference).toBe("sse");
		expect(read("settings.json")).toEqual({});
	});
});
