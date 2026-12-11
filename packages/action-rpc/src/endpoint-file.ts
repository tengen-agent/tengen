import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type BootstrapResolveOptions, readTengenBootstrapPointer } from "./home-pointer.js";
import type { ActionRpcEndpoint } from "./types.js";

export const ACTION_RPC_ENDPOINT_FILE_ENV = "TENGEN_ACTION_RPC_ENDPOINT_FILE";
export const TENGEN_HOME_ENV = "TENGEN_HOME";
export const TENGEN_CONFIG_DIR_ENV = "TENGEN_CONFIG_DIR";

/**
 * 默认配置目录名（即品牌名）。这是整个仓库配置目录的唯一来源——
 * 既用于用户主目录根（~/<name>），也用于项目内目录（projectDir/<name>）。
 * 改品牌只改这一处；按环境隔离（如 dev）则用 TENGEN_CONFIG_DIR 覆盖。
 */
export const DEFAULT_CONFIG_DIR_NAME = ".tengen";

function expandTilde(p: string, home = homedir()): string {
	if (p === "~") return home;
	if (p.startsWith("~/") || p.startsWith("~\\")) return join(home, p.slice(2));
	return p;
}

/** 当前是否由外部环境变量强制指定了数据目录（优先级高于引导指针）。 */
export function getTengenHomeEnvOverride(
	env: NodeJS.ProcessEnv = process.env,
): "TENGEN_HOME" | "TENGEN_CONFIG_DIR" | undefined {
	if (env[TENGEN_HOME_ENV]?.trim()) return "TENGEN_HOME";
	if (env[TENGEN_CONFIG_DIR_ENV]?.trim()) return "TENGEN_CONFIG_DIR";
	return undefined;
}

/**
 * 配置目录名。TENGEN_CONFIG_DIR 覆盖，否则用默认品牌名。
 * 用户主目录根与项目内目录都从它派生，保证两者始终一致。
 */
export function getTengenConfigDirName(env: NodeJS.ProcessEnv = process.env): string {
	return env[TENGEN_CONFIG_DIR_ENV]?.trim() || DEFAULT_CONFIG_DIR_NAME;
}

/**
 * 用户主目录下的数据根解析优先级：
 * 1. TENGEN_HOME（绝对路径，支持 ~ 展开）
 * 2. TENGEN_CONFIG_DIR（开发/E2E 隔离态，显式跳过正式版引导指针）
 * 3. home-pointer.json 中的 tengenHome
 * 4. ~/<DEFAULT_CONFIG_DIR_NAME>
 */
export function getTengenHomePath(options: BootstrapResolveOptions = {}): string {
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	const explicit = env[TENGEN_HOME_ENV]?.trim();
	if (explicit) return expandTilde(explicit, home);

	const explicitConfigDir = env[TENGEN_CONFIG_DIR_ENV]?.trim();
	if (explicitConfigDir) return join(home, explicitConfigDir);

	const pointer = readTengenBootstrapPointer(options);
	if (pointer?.tengenHome) return expandTilde(pointer.tengenHome, home);

	return join(home, DEFAULT_CONFIG_DIR_NAME);
}

export function getActionRpcEndpointFilePath(): string {
	const envPath = process.env[ACTION_RPC_ENDPOINT_FILE_ENV];
	if (envPath) return envPath;
	return join(getTengenHomePath(), "action-server.json");
}

function parseActionRpcEndpoint(value: unknown, endpointFilePath: string): ActionRpcEndpoint {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Invalid action server endpoint file: ${endpointFilePath}`);
	}
	const input = value as Record<string, unknown>;
	if (
		input.transport !== "http" ||
		typeof input.url !== "string" ||
		input.url.length === 0 ||
		typeof input.token !== "string" ||
		input.token.length === 0
	) {
		throw new Error(`Invalid action server endpoint file: ${endpointFilePath}`);
	}
	return { transport: "http", url: input.url, token: input.token };
}

/** Read and validate the endpoint advertised by the running Desktop host. */
export async function readActionRpcEndpoint(): Promise<ActionRpcEndpoint> {
	const endpointFilePath = getActionRpcEndpointFilePath();
	const raw = await readFile(endpointFilePath, "utf8");
	return parseActionRpcEndpoint(JSON.parse(raw) as unknown, endpointFilePath);
}
