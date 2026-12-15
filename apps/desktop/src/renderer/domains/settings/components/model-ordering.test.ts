import { describe, expect, it } from "vitest";
import { mergePreservingPresetModelOrder } from "../../../../shared/preset-models.js";
import { pinModelToTop, pinProviderToTop, reorderProviderModels, reorderProvidersMap } from "./model-ordering";

describe("model-ordering", () => {
	it("reorders provider keys forward, backward, to the end, and ignores no-op drops", () => {
		const providers = { alpha: 1, beta: 2, gamma: 3 };

		expect(Object.keys(reorderProvidersMap(providers, "gamma", "alpha") ?? {})).toEqual(["gamma", "alpha", "beta"]);
		expect(Object.keys(reorderProvidersMap(providers, "alpha", "gamma") ?? {})).toEqual(["beta", "alpha", "gamma"]);
		expect(Object.keys(reorderProvidersMap(providers, "alpha", null) ?? {})).toEqual(["beta", "gamma", "alpha"]);

		// 落在自己当前位置之前或紧邻之后视为未拖动。
		expect(reorderProvidersMap(providers, "beta", "beta")).toBeNull();
		expect(reorderProvidersMap(providers, "beta", "gamma")).toBeNull();
		expect(reorderProvidersMap(providers, "gamma", null)).toBeNull();
	});

	it("pins a provider to the top and returns null when already first", () => {
		const providers = { alpha: 1, beta: 2, gamma: 3 };

		expect(Object.keys(pinProviderToTop(providers, "gamma") ?? {})).toEqual(["gamma", "alpha", "beta"]);
		expect(pinProviderToTop(providers, "alpha")).toBeNull();
	});

	it("reorders and pins provider models by id", () => {
		const models = [{ id: "m1" }, { id: "m2" }, { id: "m3" }];

		expect(reorderProviderModels(models, "m3", "m1")?.map((m) => m.id)).toEqual(["m3", "m1", "m2"]);
		expect(reorderProviderModels(models, "m1", null)?.map((m) => m.id)).toEqual(["m2", "m3", "m1"]);
		expect(reorderProviderModels(models, "m2", "m3")).toBeNull();
		expect(pinModelToTop(models, "m3")?.map((m) => m.id)).toEqual(["m3", "m1", "m2"]);
		expect(pinModelToTop(models, "m1")).toBeNull();
	});

	it("preserves existing user order while refreshing metadata and appending newly added models", () => {
		const existing = [
			{ id: "m3", name: "Old M3" },
			{ id: "m1", name: "Old M1" },
			{ id: "removed", name: "Gone" },
		];
		const incoming = [
			{ id: "m1", name: "New M1" },
			{ id: "m2", name: "Brand New M2" },
			{ id: "m3", name: "New M3" },
		];

		expect(mergePreservingPresetModelOrder(existing, incoming)).toEqual([
			{ id: "m3", name: "New M3" },
			{ id: "m1", name: "New M1" },
			{ id: "m2", name: "Brand New M2" },
		]);
		expect(mergePreservingPresetModelOrder([], incoming)).toEqual(incoming);
	});
});
