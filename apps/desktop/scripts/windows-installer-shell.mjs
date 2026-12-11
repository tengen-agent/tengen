import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

export const TENGEN_WINDOWS_APP_ID = "{3C18E870-2D54-4C2B-A7A6-3E4BD15F37EB}";
export const OVERLAY_MAGIC = "TENGEN_INNO_OVL1";
export const OVERLAY_FORMAT_VERSION = 1;
export const OVERLAY_HEADER_SIZE = 64;

const GO_ARCH_BY_WINDOWS_ARCH = {
	arm64: "arm64",
	x64: "amd64",
};

const defaultShellSourceDir = join(import.meta.dirname, "..", "native", "windows-installer");
const defaultIconPath = join(import.meta.dirname, "..", "build", "icon.ico");

function parseSemverParts(version) {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	if (!match) {
		throw new Error(`[windows-installer-shell] invalid version: ${version}`);
	}
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function encodeOverlayHeader(payloadSize, payloadSha256) {
	if (!Number.isSafeInteger(payloadSize) || payloadSize <= 0) {
		throw new Error(`[windows-installer-shell] invalid payload size: ${payloadSize}`);
	}
	if (!Buffer.isBuffer(payloadSha256) || payloadSha256.length !== 32) {
		throw new Error("[windows-installer-shell] payload SHA-256 must be 32 bytes");
	}
	const header = Buffer.alloc(OVERLAY_HEADER_SIZE);
	header.write(OVERLAY_MAGIC, 0, 16, "ascii");
	header.writeUInt32LE(OVERLAY_FORMAT_VERSION, 16);
	header.writeUInt32LE(0, 20);
	header.writeBigUInt64LE(BigInt(payloadSize), 24);
	payloadSha256.copy(header, 32);
	return header;
}

export function buildWindowsInstallerShell({
	arch,
	version,
	outputPath,
	sourceDir = defaultShellSourceDir,
	appId = TENGEN_WINDOWS_APP_ID,
}) {
	const goArch = GO_ARCH_BY_WINDOWS_ARCH[arch];
	if (!goArch) {
		throw new Error(`[windows-installer-shell] unsupported Windows architecture: ${arch}`);
	}
	parseSemverParts(version);
	const ldflags = [
		"-H=windowsgui",
		"-s",
		"-w",
		`-X main.appVersion=${version}`,
		`-X main.appArch=${arch}`,
		`-X main.appID=${appId}`,
	].join(" ");

	execFileSync(process.platform === "win32" ? "go.exe" : "go", [
		"build",
		"-trimpath",
		"-ldflags",
		ldflags,
		"-o",
		outputPath,
		".",
	], {
		cwd: sourceDir,
		env: {
			...process.env,
			CGO_ENABLED: "0",
			GOARCH: goArch,
			GOOS: "windows",
		},
		stdio: "inherit",
	});
}

export async function brandInstallerExecutable({
	executablePath,
	iconPath = defaultIconPath,
	version,
	arch,
}) {
	const [major, minor, patch] = parseSemverParts(version);
	const executable = NtExecutable.from(await readFile(executablePath), { ignoreCert: true });
	const resource = NtExecutableResource.from(executable);
	const language = { lang: 1033, codepage: 1200 };

	const versionInfo = Resource.VersionInfo.createEmpty();
	versionInfo.setFileVersion(major, minor, patch, 0, language.lang);
	versionInfo.setProductVersion(major, minor, patch, 0, language.lang);
	versionInfo.setStringValues(language, {
		CompanyName: "Tengen",
		FileDescription: "Tengen Setup",
		FileVersion: `${version}.0`,
		InternalName: "TengenSetup",
		OriginalFilename: `Tengen-${version}-win-${arch}.exe`,
		ProductName: "Tengen",
		ProductVersion: version,
	});
	versionInfo.outputToResourceEntries(resource.entries);

	const icons = Data.IconFile.from(await readFile(iconPath)).icons.map(({ data }) => data);
	Resource.IconGroupEntry.replaceIconsForResource(resource.entries, 1, language.lang, icons);

	resource.outputResource(executable);
	await writeFile(executablePath, Buffer.from(executable.generate()));
}

async function hashFileSha256(filePath) {
	const hash = createHash("sha256");
	await pipeline(createReadStream(filePath), hash);
	return hash.digest();
}

async function appendFileToStream(filePath, destination) {
	await new Promise((resolve, reject) => {
		const source = createReadStream(filePath);
		source.on("error", reject);
		source.on("end", resolve);
		source.pipe(destination, { end: false });
	});
}

export async function packInstallerWithOverlay({ stubPath, payloadPath, outputPath }) {
	const [stubStat, payloadStat, payloadSha256] = await Promise.all([
		stat(stubPath),
		stat(payloadPath),
		hashFileSha256(payloadPath),
	]);
	const header = encodeOverlayHeader(payloadStat.size, payloadSha256);

	const output = createWriteStream(outputPath);
	const finished = new Promise((resolve, reject) => {
		output.once("error", reject);
		output.once("finish", resolve);
	});

	try {
		await appendFileToStream(stubPath, output);
		await new Promise((resolve, reject) => {
			output.write(header, (error) => (error ? reject(error) : resolve()));
		});
		await appendFileToStream(payloadPath, output);
		output.end();
		await finished;
	} catch (error) {
		output.destroy();
		throw error;
	}

	return {
		payloadSha256: payloadSha256.toString("hex"),
		payloadSize: payloadStat.size,
		totalSize: stubStat.size + header.length + payloadStat.size,
	};
}
