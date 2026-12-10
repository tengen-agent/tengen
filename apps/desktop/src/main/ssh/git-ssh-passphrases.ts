import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { CredentialRef, CredentialVault } from "../credentials/credential-vault.js";
import type { SshPromptAnswer } from "./askpass-server.js";
import type { GitSshChallenge } from "./git-ssh-transport.js";
import type { SshPromptUserAnswer, SshPromptUserRequest } from "./ssh-prompt-service.js";

const NAMESPACE = "git-ssh";
const MAX_KEY_BYTES = 256 * 1024;
let forgetGeneration = 0;

type Vault = Pick<CredentialVault, "isAvailable" | "get" | "put" | "remove" | "listRefs">;

export function forgetGitSshPassphrases(vault: Vault): void {
	forgetGeneration++;
	for (const ref of vault.listRefs(NAMESPACE)) vault.remove(ref);
}

export async function resolveGitSshKeyIdentity(path: string, cwd: string): Promise<string | undefined> {
	const nativePath = process.platform === "win32" ? path.replace(/^\/(?:cygdrive\/)?([A-Za-z])\//, "$1:/") : path;
	const file = isAbsolute(nativePath) ? nativePath : resolve(cwd, nativePath);
	try {
		if (!(await stat(file)).isFile()) return;
		const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		try {
			const info = await handle.stat();
			if (!info.isFile() || info.size === 0 || info.size > MAX_KEY_BYTES) return;
			const buffer = Buffer.alloc(info.size + 1);
			try {
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
				if (
					bytesRead !== info.size ||
					!/^-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\r?\n/.test(buffer.toString("ascii", 0, 70))
				)
					return;
				// Read the actual identity OpenSSH named, not a potentially stale sibling .pub file.
				// A replacement or passphrase rotation changes this identity and never reuses the old password.
				return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
			} finally {
				buffer.fill(0);
			}
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof Error && "code" in error) return undefined;
		throw error;
	}
}

interface GitSshPassphraseOptions {
	readonly cwd: string;
	readonly operation: "fetch" | "pull" | "push";
	readonly vault: Vault;
	readonly ask: (request: SshPromptUserRequest, signal: AbortSignal) => Promise<SshPromptUserAnswer>;
	readonly onStorageError: (action: "read" | "write" | "remove") => void;
}

export class GitSshPassphrases {
	private readonly generation = forgetGeneration;
	private readonly attempts = new Map<string, { value: string; fromVault: boolean }>();
	private readonly pending = new Map<string, string>();

	constructor(private readonly options: GitSshPassphraseOptions) {}

	prompt = async (challenge: GitSshChallenge): Promise<SshPromptAnswer> => {
		if (challenge.signal.aborted) return { ok: false };
		const { cwd, operation, vault, ask, onStorageError } = this.options;
		const base = {
			hostId: challenge.target,
			hostLabel: challenge.target,
			prompt: challenge.prompt,
			gitOperation: operation,
		};
		if (
			challenge.hint === "confirm" ||
			/(?:^|\n)Are you sure you want to continue connecting \(yes\/no/i.test(challenge.prompt)
		) {
			const answer = await ask({ ...base, kind: "confirm", rememberable: false }, challenge.signal);
			return answer.ok ? { ok: true, value: "yes" } : { ok: false };
		}
		const path = /^Enter passphrase for key '([^\r\n]+)':\s*$/.exec(challenge.prompt)?.[1];
		if (!path || path.includes("\0")) return { ok: false };
		const identity = await resolveGitSshKeyIdentity(path, cwd);
		if (challenge.signal.aborted) return { ok: false };
		const attemptKey = `${challenge.round}:${identity ?? path}`;
		const previous = this.attempts.get(attemptKey);
		const rememberable = identity !== undefined && this.generation === forgetGeneration && vault.isAvailable();
		if (rememberable) {
			const ref = this.ref(identity);
			if (previous) {
				if (this.pending.get(identity) === previous.value) this.pending.delete(identity);
				try {
					if (previous.fromVault && vault.get(ref) === previous.value) vault.remove(ref);
				} catch {
					onStorageError("remove");
				}
			} else {
				let stored = this.pending.get(identity);
				const fromVault = stored === undefined;
				if (fromVault) {
					try {
						stored = vault.get(ref);
					} catch {
						onStorageError("read");
					}
				}
				if (stored) {
					this.attempts.set(attemptKey, { value: stored, fromVault });
					return { ok: true, value: stored };
				}
			}
		}
		const answer = await ask({ ...base, kind: "passphrase", rememberable }, challenge.signal);
		if (challenge.signal.aborted || !answer.ok || !answer.value || /[\r\n\0]/.test(answer.value))
			return { ok: false };
		if (rememberable && answer.remember) this.pending.set(identity, answer.value);
		this.attempts.set(attemptKey, { value: answer.value, fromVault: false });
		return { ok: true, value: answer.value };
	};

	finish(success: boolean): void {
		if (success && this.generation === forgetGeneration) {
			for (const [identity, value] of this.pending) {
				try {
					this.options.vault.put(this.ref(identity), value, { kind: "passphrase", consumer: NAMESPACE });
				} catch {
					this.options.onStorageError("write");
				}
			}
		}
		this.pending.clear();
		this.attempts.clear();
	}

	private ref(identity: string): CredentialRef {
		return { namespace: NAMESPACE, ownerId: identity, name: "passphrase" };
	}
}
