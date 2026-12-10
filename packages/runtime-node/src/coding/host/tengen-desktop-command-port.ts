import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import nodePath from "node:path";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { getTengenHomePath } from "@tengen/action-rpc";
import {
	type CommandProcessPort,
	DesktopCommandAbortedError,
	type DesktopCommandPort,
} from "../shared/desktop-command.js";
import { createNodeCommandProcessHost, NodeCommandProcessAbortedError } from "./command-process.js";

const DesktopConfigSchema = Type.Object(
	{ tengenAppPath: Type.Optional(Type.String({ minLength: 1 })) },
	{ additionalProperties: true },
);

export interface NodeTengenDesktopCommandPortOptions {
	readonly commandProcess?: CommandProcessPort;
	readonly platform?: NodeJS.Platform;
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly tengenHomePath?: string;
	readonly fileExists?: (filePath: string) => Promise<boolean>;
	readonly readTextFile?: (filePath: string) => Promise<string>;
}

export function createNodeTengenDesktopCommandPort(
	options: NodeTengenDesktopCommandPortOptions = {},
): DesktopCommandPort {
	const commandProcess = options.commandProcess ?? createNodeCommandProcessHost();
	const locationOptions: TengenExecutableLocationOptions = {
		platform: options.platform ?? process.platform,
		environment: options.environment ?? process.env,
		tengenHomePath: options.tengenHomePath,
		fileExists: options.fileExists ?? defaultFileExists,
		readTextFile: options.readTextFile ?? defaultReadTextFile,
	};
	return {
		locate: () => findTengenExecutable(locationOptions),
		async run(executable, args, options) {
			try {
				return await commandProcess.run(executable, args, options);
			} catch (error) {
				if (error instanceof NodeCommandProcessAbortedError) throw new DesktopCommandAbortedError();
				throw error;
			}
		},
	};
}

let sharedDesktopCommandPort: DesktopCommandPort | undefined;

/** 进程级共享的桌面端命令端口：工具与图片文字识别器复用同一份定位与执行实现。 */
export function getNodeTengenDesktopCommandPort(): DesktopCommandPort {
	sharedDesktopCommandPort ??= createNodeTengenDesktopCommandPort();
	return sharedDesktopCommandPort;
}

interface TengenExecutableLocationOptions {
	readonly platform: NodeJS.Platform;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly tengenHomePath?: string;
	readonly fileExists: (filePath: string) => Promise<boolean>;
	readonly readTextFile: (filePath: string) => Promise<string>;
}

async function findTengenExecutable(
	options: TengenExecutableLocationOptions,
): Promise<{ path: string; staleConfiguredPath?: string }> {
	const environmentPath = options.environment.TENGEN_DESKTOP_EXE;
	if (environmentPath && (await options.fileExists(environmentPath))) return { path: environmentPath };
	const configuredPath = await readConfiguredTengenAppPath(options);
	if (configuredPath && (await options.fileExists(configuredPath))) return { path: configuredPath };
	const candidates =
		options.platform === "win32"
			? [
					nodePath.join(options.environment.LOCALAPPDATA ?? "", "Programs", "Tengen", "Tengen.exe"),
					nodePath.join(options.environment.ProgramFiles ?? "C:\\Program Files", "Tengen", "Tengen.exe"),
				]
			: ["/Applications/Tengen.app/Contents/MacOS/Tengen", "/usr/local/bin/tengen-desktop"];
	for (const candidate of candidates) {
		if (candidate && (await options.fileExists(candidate))) {
			return { path: candidate, staleConfiguredPath: configuredPath };
		}
	}
	const staleNote = configuredPath ? ` Configured tengenAppPath is stale: ${configuredPath}` : "";
	throw new Error(
		`Tengen Desktop executable not found. Set TENGEN_DESKTOP_EXE or start Tengen Desktop once to write tengenAppPath.${staleNote}`,
	);
}

async function readConfiguredTengenAppPath(options: TengenExecutableLocationOptions): Promise<string | undefined> {
	try {
		const raw = await options.readTextFile(
			nodePath.join(options.tengenHomePath ?? getTengenHomePath(), "desktop-config.json"),
		);
		const parsed: unknown = JSON.parse(raw);
		return Value.Check(DesktopConfigSchema, parsed) ? parsed.tengenAppPath : undefined;
	} catch {
		return undefined;
	}
}

async function defaultFileExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.X_OK);
		return true;
	} catch {
		try {
			await access(filePath, constants.F_OK);
			return true;
		} catch {
			return false;
		}
	}
}

function defaultReadTextFile(filePath: string): Promise<string> {
	return readFile(filePath, "utf8");
}
