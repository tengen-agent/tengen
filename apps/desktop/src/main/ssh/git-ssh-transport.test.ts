import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CredentialVault } from "../credentials/credential-vault.js";
import { forgetGitSshPassphrases, GitSshPassphrases } from "./git-ssh-passphrases.js";
import { createGitSshTransport } from "./git-ssh-transport.js";
import type { SshPromptUserAnswer, SshPromptUserRequest } from "./ssh-prompt-service.js";

const run = promisify(execFile);
const desktop = join(import.meta.dirname, "../../..");
const native = join(desktop, "native", "git-ssh");
const suffix = process.platform === "win32" ? ".exe" : "";
const secret = "fixture passphrase";
const testKey = randomBytes(32);
const env: NodeJS.ProcessEnv = {
	...process.env,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
};
delete env.GIT_SSH;
delete env.GIT_SSH_COMMAND;
let working: string;
let launcher: string;
let fakeSsh: string;

beforeAll(async () => {
	const root = join(desktop, "dist");
	await mkdir(root, { recursive: true });
	working = await mkdtemp(join(root, "git ssh test-"));
	launcher = join(working, `tengen-git-ssh${suffix}`);
	fakeSsh = join(working, `fake-ssh${suffix}`);
	await Promise.all([
		run(process.execPath, [join(desktop, "scripts", "build-git-ssh.mjs"), working]),
		run("go", ["build", "-o", fakeSsh, "./testdata/fake-ssh"], { cwd: native }),
	]);
}, 60_000);

afterAll(async () => {
	if (working) await rm(working, { recursive: true, force: true, maxRetries: 4 });
});

function openVault(home: string, available = true): CredentialVault {
	return new CredentialVault(home, {
		backend: "test-aes",
		isAvailable: () => available,
		encrypt(value) {
			const iv = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", testKey, iv);
			const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
			return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
		},
		decrypt(value) {
			const record = Buffer.from(value, "base64");
			const decipher = createDecipheriv("aes-256-gcm", testKey, record.subarray(0, 12));
			decipher.setAuthTag(record.subarray(12, 28));
			return Buffer.concat([decipher.update(record.subarray(28)), decipher.final()]).toString("utf8");
		},
	});
}

async function fixture() {
	const home = await mkdtemp(join(working, "case-"));
	const cwd = join(home, "checkout");
	const remote = join(home, "remote");
	const key = join(home, "temp key");
	await Promise.all([
		run("git", ["init", "--bare", remote], { env }),
		run("git", ["init", "-b", "main", cwd], { env }),
		run("ssh-keygen", ["-q", "-t", "ed25519", "-N", secret, "-f", key], { env }),
	]);
	await run("git", ["remote", "add", "origin", "git@fixture.test:repo"], { cwd, env });
	await run(
		"git",
		["-c", "user.email=test@fixture.test", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "fixture"],
		{ cwd, env },
	);
	return { home, cwd, remote, key, vaultPath: join(home, "vault") };
}

async function operate(
	f: Awaited<ReturnType<typeof fixture>>,
	operation: "fetch" | "push",
	vault: CredentialVault,
	ask: (request: SshPromptUserRequest) => SshPromptUserAnswer,
	agent = false,
): Promise<void> {
	const secrets = new GitSshPassphrases({
		cwd: f.cwd,
		operation,
		vault,
		ask: async (request) => ask(request),
		onStorageError: (action) => {
			throw new Error(action);
		},
	});
	const transport = await createGitSshTransport({
		cwd: f.cwd,
		ssh: fakeSsh,
		launcher,
		entry: join(working, "git-ssh-client.cjs"),
		node: process.execPath,
		env: {
			...env,
			TENGEN_GIT_SSH_TEST_GIT: process.platform === "win32" ? "git.exe" : "git",
			TENGEN_GIT_SSH_TEST_KEY: f.key,
			TENGEN_GIT_SSH_TEST_REMOTE: f.remote,
			...(agent ? { TENGEN_GIT_SSH_TEST_AGENT: "1" } : {}),
		},
		prompt: secrets.prompt,
	});
	let success = false;
	try {
		await expect(
			run(launcher, ["Enter passphrase for key 'forged': "], {
				env: { ...env, ...transport.env, TENGEN_GIT_SSH_MODE: "askpass" },
				timeout: 5_000,
			}),
		).rejects.toMatchObject({ code: 1, stdout: "" });
		await run("git", operation === "fetch" ? ["fetch", "--all"] : ["push", "-u", "origin", "main"], {
			cwd: f.cwd,
			env: { ...env, ...transport.env },
			timeout: 10_000,
		});
		success = true;
	} finally {
		transport.close();
		secrets.finish(success);
	}
}

// Give the multi-step flow time to finish on loaded CI workers, while keeping
// the shorter deadlines on individual Git and launcher operations.
describe("Git SSH authentication through the native launcher", { timeout: 60_000 }, () => {
	it("fetches with a passphrase, pushes after reopening the encrypted vault, and prompts after forgetting", async () => {
		const f = await fixture();
		const vault = openVault(f.vaultPath);
		const promptModes: string[] = [];
		await operate(f, "fetch", vault, (request) => {
			expect(request).toMatchObject({ gitOperation: "fetch", kind: "passphrase", rememberable: true });
			promptModes.push(request.kind);
			return { ok: true, value: secret, remember: true };
		});
		expect(promptModes).toEqual(["passphrase"]);
		const [file] = await readdir(f.vaultPath);
		expect(await readFile(join(f.vaultPath, file), "utf8")).not.toContain(secret);

		const reopened = openVault(f.vaultPath);
		await operate(f, "push", reopened, () => {
			throw new Error("saved passphrase should be used without opening a dialog");
		});
		const result = await run("git", ["rev-parse", "refs/heads/main"], { cwd: f.remote, env });
		expect(result.stdout.trim()).toMatch(/^[a-f\d]{40,64}$/);
		forgetGitSshPassphrases(reopened);
		expect(reopened.listRefs("git-ssh")).toEqual([]);
		await operate(f, "fetch", reopened, () => ({ ok: true, value: secret }));
		expect(reopened.listRefs("git-ssh")).toEqual([]);
	});

	it("allows one-time input without secure storage; cancelled prompts never write; agents never prompt", async () => {
		const f = await fixture();
		const vault = openVault(f.vaultPath, false);
		await expect(operate(f, "fetch", vault, () => ({ ok: false }))).rejects.toMatchObject({
			stderr: expect.stringContaining("fixture SSH authentication failed"),
		});
		await operate(f, "fetch", vault, (request) => {
			expect(request.rememberable).toBe(false);
			return { ok: true, value: secret, remember: true };
		});
		await operate(
			f,
			"fetch",
			vault,
			() => {
				throw new Error("an available agent must not prompt");
			},
			true,
		);
		expect(vault.listRefs("git-ssh")).toEqual([]);
	});

	it("invalidates stale passphrases once and accepts a corrected entry in the same operation", async () => {
		const f = await fixture();
		const vault = openVault(f.vaultPath);
		await operate(f, "fetch", vault, () => ({ ok: true, value: secret, remember: true }));
		const [ref] = vault.listRefs("git-ssh");
		vault.put(ref, "stale passphrase");
		await operate(f, "fetch", vault, () => {
			expect(vault.get(ref)).toBeUndefined();
			return { ok: true, value: secret, remember: true };
		});
		expect(vault.get(ref)).toBe(secret);
	});
});
