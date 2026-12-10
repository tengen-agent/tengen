import { appendFileSync } from "node:fs";
import { resolveClientBuildProfile } from "../release/client-build-profile.mjs";

function resolveMatrix(kind, profile) {
	if (kind === "packaged") {
		const include = [
			{ platform: "Windows", runner: "windows-latest", "build-command": "pack:win:test" },
			{ platform: "macOS", runner: "macos-latest", "build-command": "dist:mac:test" },
		];
		if (profile === "full") {
			include.push({ platform: "Linux", runner: "ubuntu-latest", "build-command": "dist:linux:test" });
		}
		return { include };
	}
	if (kind === "upgrade") {
		const include = [{ platform: "windows", runner: "windows-latest" }];
		if (profile === "full") {
			include.push({ platform: "macos", runner: "macos-latest" }, { platform: "linux", runner: "ubuntu-latest" });
		}
		return { include };
	}
	throw new Error(`Unknown client check matrix ${JSON.stringify(kind)}; expected packaged or upgrade`);
}

const profile = resolveClientBuildProfile(process.env.TENGEN_CLIENT_BUILD_PROFILE);
const matrix = resolveMatrix(process.argv[2], profile);
appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`);
