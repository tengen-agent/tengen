import { getFsApi, getGitCommand } from "./runtime";
import type { ChangeEntry, ChangeSection } from "./types";

/**
 * Where one version of a file can be read from: a git object named by `spec`
 * (`<tree-ish>:<path>`, or `:<path>` for the index), or the file on disk.
 */
export type FileVersionSource =
	| { kind: "object"; root: string; spec: string }
	| { kind: "worktree"; path: string };

/** The two versions a change compares; null where the change has no such side (added, deleted). */
export interface FileVersions {
	/** Name with extension, which decides the previewer. */
	name: string;
	before: FileVersionSource | null;
	after: FileVersionSource | null;
}

function basename(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

function fromBase64(text: string): Uint8Array {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export async function readFileVersion(source: FileVersionSource): Promise<Uint8Array> {
	if (source.kind === "worktree") return fromBase64((await getFsApi().readBinaryFile(source.path)).data);
	const res = await getGitCommand().run("git", ["cat-file", "blob", source.spec], {
		cwd: source.root,
		stdoutEncoding: "base64",
	});
	if (res.exitCode !== 0) {
		throw new Error(res.stderr.trim() || `git cat-file failed (exit ${res.exitCode})`);
	}
	return fromBase64(res.stdout);
}

/**
 * Both sides of a working change, matching what the diff of its section shows:
 * staged changes compare HEAD with the index, unstaged ones the index with the
 * file on disk, and untracked files have only the disk side. Conflicts have no
 * meaningful pair and get none.
 */
export function workingFileVersions(root: string, entry: ChangeEntry, section: ChangeSection): FileVersions | null {
	if (section === "conflict") return null;
	const name = basename(entry.path);
	const oldPath = entry.origPath ?? entry.path;
	if (section === "staged") {
		return {
			name,
			before: entry.code === "A" ? null : { kind: "object", root, spec: `HEAD:${oldPath}` },
			after: entry.code === "D" ? null : { kind: "object", root, spec: `:${entry.path}` },
		};
	}
	return {
		name,
		before: entry.code === "U" ? null : { kind: "object", root, spec: `:${oldPath}` },
		after: entry.code === "D" ? null : { kind: "worktree", path: `${root}/${entry.path}` },
	};
}

/** Both sides of a file in a commit, against its first parent (the same pair `git show` diffs). */
export function commitFileVersions(root: string, hash: string, entry: ChangeEntry): FileVersions {
	return {
		name: basename(entry.path),
		before: entry.code === "A" ? null : { kind: "object", root, spec: `${hash}^:${entry.origPath ?? entry.path}` },
		after: entry.code === "D" ? null : { kind: "object", root, spec: `${hash}:${entry.path}` },
	};
}
