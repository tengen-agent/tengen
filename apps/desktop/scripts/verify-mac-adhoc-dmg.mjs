import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readlinkSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_PACKAGE_FORBIDDEN_RESOURCE_DIRS } from "./packaged-resource-contract.mjs";

function resolveArchitecture(argv) {
	if (argv.length !== 2 || argv[0] !== "--arch" || !["arm64", "x64"].includes(argv[1])) {
		throw new Error("Usage: node scripts/verify-mac-adhoc-dmg.mjs --arch <arm64|x64>");
	}
	return argv[1];
}

function resolveDmgPath(cwd) {
	const releaseDir = join(cwd, "release");
	const entries = readdirSync(releaseDir, { withFileTypes: true }).filter((entry) => entry.name.endsWith(".dmg"));
	if (entries.length !== 1 || !entries[0].isFile()) {
		throw new Error(`Expected exactly one DMG file in ${releaseDir}; found: ${entries.map(({ name }) => name).join(", ") || "none"}`);
	}
	return join(releaseDir, entries[0].name);
}

function makeRunner(spawn) {
	return function run(command, args) {
		const { error, signal, status, stdout, stderr } = spawn(command, args, { encoding: "utf8" });
		if (status !== 0 || error) {
			const reason = error?.message || signal || `exit ${status}`;
			throw new Error(`${command} ${args.join(" ")} failed (${reason}): ${stderr || stdout || "no output"}`);
		}
		return { stdout, stderr };
	};
}

function verifyBinary(run, app, appRelativePath, expectedArchitecture) {
	const binary = realpathSync(join(app, appRelativePath));
	const pathInsideApp = relative(app, binary);
	if (!pathInsideApp || pathInsideApp === ".." || pathInsideApp.startsWith(`..${sep}`) || isAbsolute(pathInsideApp) || !statSync(binary).isFile()) {
		throw new Error(`Expected ${appRelativePath} to resolve to a binary inside Tengen.app`);
	}
	const { stdout } = run("lipo", ["-archs", binary]);
	const architectures = stdout.trim();
	if (architectures !== expectedArchitecture) {
		throw new Error(`${appRelativePath}: expected architecture ${expectedArchitecture}, found ${architectures || "none"}`);
	}
	return binary;
}

function verifyMountedApp(run, mountPoint, arch, readLink) {
	const entries = readdirSync(mountPoint, { withFileTypes: true }).filter(({ name }) => !name.startsWith("."));
	const appPath = join(mountPoint, "Tengen.app");
	if (
		entries.length !== 2 ||
		!entries.some((entry) => entry.name === "Tengen.app" && entry.isDirectory()) ||
		!entries.some((entry) => entry.name === "Applications" && entry.isSymbolicLink()) ||
		readLink(join(mountPoint, "Applications")) !== "/Applications"
	) {
		throw new Error("Expected the DMG to contain only Tengen.app and an /Applications shortcut");
	}
	const app = realpathSync(appPath);
	const resources = join(app, "Contents", "Resources");
	const resourceEntries = readdirSync(resources);
	if (resourceEntries.includes("app-update.yml")) {
		throw new Error("macOS ad-hoc DMG must not contain Contents/Resources/app-update.yml");
	}
	// 默认包不内置 Node.js / Python，也不带语音模型（ADR-0164、ADR-0165）。
	for (const directory of DEFAULT_PACKAGE_FORBIDDEN_RESOURCE_DIRS) {
		if (resourceEntries.includes(directory)) {
			throw new Error(`macOS ad-hoc DMG must not contain Contents/Resources/${directory}`);
		}
	}

	run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
	const signature = run("codesign", ["-dv", "--verbose=4", app]);
	if (!/^Signature=adhoc\s*$/m.test(`${signature.stdout}\n${signature.stderr}`)) {
		throw new Error("Expected Tengen.app to have Signature=adhoc");
	}

	const expectedArchitecture = arch === "x64" ? "x86_64" : arch;
	verifyBinary(run, app, "Contents/MacOS/Tengen", expectedArchitecture);
	for (const binaryPath of [
		"Contents/Frameworks/Tengen Helper.app/Contents/MacOS/Tengen Helper",
		"Contents/Resources/appshot/Tengen Computer Use.app/Contents/MacOS/Tengen Computer Use",
	]) {
		const binary = verifyBinary(run, app, binaryPath, expectedArchitecture);
		// Resources is not a standard nested-code directory. Check these binaries individually too.
		run("codesign", ["--verify", "--strict", "--verbose=2", binary]);
	}
}

function detach(run, mountPoint) {
	try {
		run("hdiutil", ["detach", mountPoint]);
	} catch (normalDetachError) {
		try {
			run("hdiutil", ["detach", "-force", mountPoint]);
		} catch (forceDetachError) {
			throw new AggregateError([normalDetachError, forceDetachError], `Could not detach ${mountPoint}`);
		}
	}
}

export function verifyMacAdhocDmg({ argv, cwd = process.cwd(), spawn = spawnSync, readLink = readlinkSync }) {
	const arch = resolveArchitecture(argv);
	const dmg = resolveDmgPath(cwd);
	const mountPoint = mkdtempSync(join(tmpdir(), "tengen-adhoc-dmg-"));
	const run = makeRunner(spawn);
	const originalDevice = statSync(mountPoint).dev;
	let mounted = false;
	let verificationError;
	try {
		run("hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mountPoint, dmg]);
		mounted = true;
		verifyMountedApp(run, mountPoint, arch, readLink);
	} catch (error) {
		verificationError = error;
		throw error;
	} finally {
		try {
			// Also detach if hdiutil mounted the image but returned a failure afterwards.
			const currentMountDevice = mounted ? undefined : statSync(mountPoint, { throwIfNoEntry: false })?.dev;
			if (mounted || (currentMountDevice !== undefined && currentMountDevice !== originalDevice)) detach(run, mountPoint);
			// hdiutil can remove its mountpoint during detach. Never recursively delete a mountpoint.
			try {
				rmdirSync(mountPoint);
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
		} catch (cleanupError) {
			if (verificationError) {
				throw new AggregateError([verificationError, cleanupError], "DMG verification and cleanup both failed");
			}
			throw cleanupError;
		}
	}
	return dmg;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		if (process.platform !== "darwin") throw new Error("DMG verification requires macOS");
		const dmg = verifyMacAdhocDmg({ argv: process.argv.slice(2) });
		console.log(`[verify-mac-adhoc-dmg] Verified ${dmg}`);
	} catch (error) {
		console.error("[verify-mac-adhoc-dmg]", error);
		process.exitCode = 1;
	}
}
