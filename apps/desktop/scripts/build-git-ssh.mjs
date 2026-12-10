import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const desktop = join(import.meta.dirname, "..");
const source = join(desktop, "native", "git-ssh");

export function buildGitSshLauncher(destination, platform, arch) {
	const windows = platform === "win32";
	mkdirSync(destination, { recursive: true });
	execFileSync(process.platform === "win32" ? "go.exe" : "go", [
		"build", "-trimpath", "-ldflags", windows ? "-s -w -H windowsgui" : "-s -w", "-o",
		join(destination, windows ? "tengen-git-ssh.exe" : "tengen-git-ssh"), ".",
	], {
		cwd: source,
		env: { ...process.env, CGO_ENABLED: "0", GOOS: windows ? "windows" : platform, GOARCH: arch === "x64" ? "amd64" : arch },
		stdio: "inherit",
	});
	copyFileSync(join(source, "client.cjs"), join(destination, "git-ssh-client.cjs"));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const output = process.argv[2] ?? join(desktop, "dist", "git-ssh", `${process.platform}-${process.arch}`);
	buildGitSshLauncher(output, process.platform, process.arch);
}
