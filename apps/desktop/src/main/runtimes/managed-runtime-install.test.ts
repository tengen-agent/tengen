import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { downloadVerifiedRuntimeArchive } from "./managed-runtime-install.js";

it("rejects tampered archives and accepts the same payload only with its pinned hash", async () => {
	const root = await mkdtemp(join(tmpdir(), "tengen-managed-download-"));
	try {
		const body = "runtime archive fixture";
		const url = `data:application/octet-stream,${encodeURIComponent(body)}`;
		const signal = AbortSignal.timeout(5000);
		await expect(downloadVerifiedRuntimeArchive(url, join(root, "invalid"), "0".repeat(64), signal)).rejects.toThrow(
			"SHA-256 mismatch",
		);
		const verified = join(root, "verified");
		await downloadVerifiedRuntimeArchive(url, verified, createHash("sha256").update(body).digest("hex"), signal);
		await expect(readFile(verified, "utf8")).resolves.toBe(body);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
