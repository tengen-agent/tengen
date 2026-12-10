import { describe, expect, it } from "vitest";
import { createNodeConfigurationValueResolver } from "./configuration-value-resolver.js";

describe("Node configuration value resolver", () => {
	it("resolves environment names, literals, and headers", () => {
		const resolver = createNodeConfigurationValueResolver({
			environment: { TOKEN: "secret", EMPTY: "" },
		});

		expect(resolver.resolve("TOKEN")).toBe("secret");
		expect(resolver.resolve("env:TOKEN")).toBe("secret");
		expect(resolver.resolve("$TOKEN")).toBe("secret");
		expect(resolver.resolve(`\${TOKEN}`)).toBe("secret");
		expect(resolver.resolve("env:MISSING")).toBeUndefined();
		expect(resolver.resolve("$MISSING")).toBeUndefined();
		expect(resolver.resolve(`\${MISSING}`)).toBeUndefined();
		expect(resolver.resolve("env:EMPTY")).toBeUndefined();
		expect(resolver.resolve("literal")).toBe("literal");
		expect(resolver.resolveHeaders({ Authorization: "TOKEN", Empty: "!exit 1" })).toEqual({
			Authorization: "secret",
		});
	});

	it("supports cmd: prefix identically to ! command execution", () => {
		const resolver = createNodeConfigurationValueResolver();
		const command = `cmd:"${process.execPath}" -e "process.stdout.write('from-cmd')"`;

		expect(resolver.resolve(command)).toBe("from-cmd");
	});

	it("caches command results until explicitly cleared", () => {
		const resolver = createNodeConfigurationValueResolver();
		const command = `!"${process.execPath}" -e "process.stdout.write(String(Date.now()))"`;
		const first = resolver.resolve(command);

		expect(first).toBeTruthy();
		expect(resolver.resolve(command)).toBe(first);
		resolver.clearCache();
		expect(resolver.resolve(command)).toBeTruthy();
	});
});
