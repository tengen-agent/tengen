import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type AssetPack,
	type AssetPackFetch,
	AssetPackInstallError,
	inspectAssetPackDirectory,
	installAssetPack,
} from "./pack-installer.js";

const RECORD = ".tengen-test-pack.json";
const CONTENT = Buffer.alloc(32 * 1024, 3);
const temporaryRoots: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "tengen-asset-pack-test-"));
	temporaryRoots.push(root);
	return join(root, "packs");
}

function pack(urls: string[]): AssetPack {
	return {
		id: "test-pack",
		files: [
			{ name: "engine.bin", size: CONTENT.length, sha256: createHash("sha256").update(CONTENT).digest("hex"), urls },
		],
	};
}

/** 每个镜像地址映射到一种响应；记录请求顺序。 */
function mirrors(responses: Record<string, () => Response | Promise<Response>>): {
	fetch: AssetPackFetch;
	requested: string[];
} {
	const requested: string[] = [];
	return {
		requested,
		fetch: async (url) => {
			requested.push(url);
			const respond = responses[url];
			if (!respond) throw new TypeError(`fetch failed: ${url}`);
			return respond();
		},
	};
}

async function install(root: string, target: AssetPack, fetch: AssetPackFetch, signal = new AbortController().signal) {
	const progress: number[] = [];
	await installAssetPack({
		pack: target,
		root,
		recordFileName: RECORD,
		fetch,
		signal,
		timeouts: { responseMs: 2_000, idleMs: 2_000 },
		onProgress: (bytes) => progress.push(bytes),
	});
	return progress;
}

describe("installAssetPack mirrors", () => {
	it("falls back to the next mirror when one is unreachable or serves a wrong file", async () => {
		const root = await createRoot();
		const corrupted = Buffer.from(CONTENT);
		corrupted[10] = 9;
		const network = mirrors({
			"https://down.example/engine.bin": () => new Response(null, { status: 503 }),
			"https://stale.example/engine.bin": () => new Response(corrupted),
			"https://good.example/engine.bin": () => new Response(CONTENT),
		});
		const target = pack([
			"https://offline.example/engine.bin",
			"https://down.example/engine.bin",
			"https://stale.example/engine.bin",
			"https://good.example/engine.bin",
		]);

		const progress = await install(root, target, network.fetch);

		expect(network.requested).toEqual(target.files[0]?.urls);
		expect(await readFile(join(root, target.id, "engine.bin"))).toEqual(CONTENT);
		await expect(inspectAssetPackDirectory(target, join(root, target.id), RECORD)).resolves.toBe("ready");
		// 失败镜像已写入的字节会被回退，进度从不超过清单总量，并以总量结束。
		expect(Math.max(...progress)).toBeLessThanOrEqual(CONTENT.length);
		expect(progress.at(-1)).toBe(CONTENT.length);
	});

	it("reports the last mirror's failure and leaves nothing installed when every mirror fails", async () => {
		const root = await createRoot();
		const network = mirrors({ "https://down.example/engine.bin": () => new Response(null, { status: 404 }) });
		const target = pack(["https://offline.example/engine.bin", "https://down.example/engine.bin"]);

		await expect(install(root, target, network.fetch)).rejects.toMatchObject({ code: "network" });
		expect(await readdir(root)).toEqual([]);
	});

	it("stops at the first mirror when the user cancels", async () => {
		const root = await createRoot();
		const controller = new AbortController();
		const network = mirrors({
			"https://slow.example/engine.bin": () => {
				controller.abort();
				return new Response(CONTENT);
			},
			"https://good.example/engine.bin": () => new Response(CONTENT),
		});
		const target = pack(["https://slow.example/engine.bin", "https://good.example/engine.bin"]);

		const failure = await install(root, target, network.fetch, controller.signal).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AssetPackInstallError);
		expect(failure).toMatchObject({ code: "cancelled" });
		expect(network.requested).toEqual(["https://slow.example/engine.bin"]);
		expect(await readdir(root)).toEqual([]);
	});
});
