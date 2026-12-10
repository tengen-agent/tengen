import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { verifyMacAdhocDmg } from "./verify-mac-adhoc-dmg.mjs";

function fixture(testContext, {
	arch = "arm64",
	architecture = arch === "x64" ? "x86_64" : arch,
	attachFails = false,
	attachRemovesMountPoint = false,
	verifyFails = false,
	busy = false,
	signature = "Signature=adhoc",
} = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "tengen-adhoc-test-"));
	testContext.after(() => rmSync(cwd, { recursive: true, force: true }));
	const release = join(cwd, "release");
	mkdirSync(release);
	const dmg = join(release, `Tengen test-${arch}.dmg`);
	writeFileSync(dmg, "test image");

	const volume = join(cwd, "volume");
	const app = join(volume, "Tengen.app");
	const resources = join(app, "Contents", "Resources");
	for (const path of [
		join(app, "Contents", "MacOS", "Tengen"),
		join(app, "Contents", "Frameworks", "Tengen Helper.app", "Contents", "MacOS", "Tengen Helper"),
		join(resources, "appshot", "Tengen Computer Use.app", "Contents", "MacOS", "Tengen Computer Use"),
	]) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "fake Mach-O", { mode: 0o755 });
	}
	symlinkSync("/Applications", join(volume, "Applications"));
	writeFileSync(join(volume, ".DS_Store"), "hidden Finder metadata");

	let mountPoint;
	const calls = [];
	const spawn = (command, args) => {
		calls.push([command, ...args]);
		if (command === "hdiutil" && args[0] === "attach") {
			mountPoint = args[args.indexOf("-mountpoint") + 1];
			if (attachFails) {
				if (attachRemovesMountPoint) rmdirSync(mountPoint);
				return { status: 1, stderr: "invalid disk image" };
			}
			for (const name of readdirSync(volume)) renameSync(join(volume, name), join(mountPoint, name));
		} else if (command === "hdiutil" && args[0] === "detach") {
			assert.equal(args.at(-1), mountPoint);
			if (busy && !args.includes("-force")) return { status: 1, stderr: "resource busy" };
			for (const name of readdirSync(mountPoint)) renameSync(join(mountPoint, name), join(volume, name));
		} else if (command === "codesign") {
			if (args[0] === "-dv") return { status: 0, stdout: "", stderr: `Executable=${args.at(-1)}\n${signature}\n` };
			if (verifyFails && args.includes("--deep")) return { status: 1, stderr: "a sealed resource is missing or invalid" };
		} else if (command === "lipo") {
			return { status: 0, stdout: `${architecture}\n`, stderr: "" };
		} else {
			assert.fail(`Unexpected command: ${command}`);
		}
		return { status: 0, stdout: "", stderr: "" };
	};
	return {
		calls, dmg, release, resources,
		verify: (argv = ["--arch", arch]) => verifyMacAdhocDmg({
			argv, cwd, spawn,
			// Windows symlink APIs qualify the fixture's POSIX absolute path with the drive.
			readLink: (path) => readlinkSync(path).replace(/^[A-Za-z]:/, "").replaceAll("\\", "/"),
		}),
		mount: () => mountPoint,
		volume,
	};
}

for (const arch of ["arm64", "x64"]) {
	test(`opens the one final ${arch} DMG read-only, validates the installed app, and unmounts it`, (t) => {
		const { calls, dmg, verify, mount } = fixture(t, { arch });
		assert.equal(verify(), dmg);
		assert.deepEqual(calls[0], ["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount(), dmg]);
		const appPath = calls[1].at(-1);
		assert.equal(basename(appPath), "Tengen.app");
		assert.deepEqual(calls[1], ["codesign", "--verify", "--deep", "--strict", "--verbose=2", appPath]);
		assert.deepEqual(calls[2], ["codesign", "-dv", "--verbose=4", appPath]);
		const checkedBinaries = calls.filter(([name]) => name === "lipo").map((call) => basename(call.at(-1)));
		assert.deepEqual(checkedBinaries, ["Tengen", "Tengen Helper", "Tengen Computer Use"]);
		assert.deepEqual(calls.at(-1), ["hdiutil", "detach", mount()]);
		assert.equal(existsSync(mount()), false);
	});
}

test("rejects missing and ambiguous DMGs before attaching an image", (t) => {
	const { calls, dmg, release, verify } = fixture(t);
	assert.throws(() => verify(["--arch", "universal"]), /--arch <arm64\|x64>/);
	writeFileSync(join(release, "Tengen-previous.dmg"), "old image");
	assert.throws(() => verify(), /Expected exactly one DMG file/);
	renameSync(dmg, `${dmg}.bak`);
	renameSync(join(release, "Tengen-previous.dmg"), join(release, "Tengen-previous.bak"));
	assert.throws(() => verify(), /found: none/);
	assert.deepEqual(calls, []);
});

test("unmounts an invalid image and uses forced detach only if normal detach fails", (t) => {
	const { calls, verify, mount } = fixture(t, { verifyFails: true, busy: true });
	assert.throws(() => verify(), /a sealed resource is missing or invalid/);
	assert.deepEqual(calls.slice(-2), [
		["hdiutil", "detach", mount()],
		["hdiutil", "detach", "-force", mount()],
	]);
	assert.equal(existsSync(mount()), false);
});

for (const attachRemovesMountPoint of [false, true]) {
	test(`preserves attach failures when hdiutil ${attachRemovesMountPoint ? "removed" : "left"} the unused mountpoint`, (t) => {
		const { calls, verify, mount } = fixture(t, { attachFails: true, attachRemovesMountPoint });
		assert.throws(() => verify(), /invalid disk image/);
		assert.equal(calls.length, 1);
		assert.equal(existsSync(mount()), false);
	});
}

for (const { describe, options, arrange, error } of [
	{ describe: "a non-ad-hoc signature", options: { signature: "Authority=Developer ID Application" }, error: /Signature=adhoc/ },
	{ describe: "an App built for the wrong architecture", options: { architecture: "x86_64" }, error: /expected architecture arm64, found x86_64/ },
	{ describe: "an embedded updater configuration", arrange: ({ resources }) => writeFileSync(join(resources, "app-update.yml"), "provider: github"), error: /must not contain Contents\/Resources\/app-update.yml/ },
	{ describe: "an extra repair helper in the DMG layout", arrange: ({ volume }) => mkdirSync(join(volume, "修复已损坏.app")), error: /contain only Tengen.app and an \/Applications shortcut/ },
	{ describe: "a bundled Node.js / Python vendor directory", arrange: ({ resources }) => mkdirSync(join(resources, "vendor", "node"), { recursive: true }), error: /must not contain Contents\/Resources\/vendor/ },
	{ describe: "a bundled speech model directory", arrange: ({ resources }) => mkdirSync(join(resources, "speech-models"), { recursive: true }), error: /must not contain Contents\/Resources\/speech-models/ },
]) {
	test(`rejects ${describe} and still unmounts`, (t) => {
		const data = fixture(t, options);
		arrange?.(data);
		assert.throws(() => data.verify(), error);
		assert.deepEqual(data.calls.at(-1), ["hdiutil", "detach", data.mount()]);
		assert.equal(existsSync(data.mount()), false);
	});
}
