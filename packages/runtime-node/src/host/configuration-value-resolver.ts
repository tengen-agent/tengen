import { execSync } from "node:child_process";

export interface NodeConfigurationValueResolverOptions {
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly commandTimeoutMs?: number;
}

export interface NodeConfigurationValueResolver {
	resolve(value: string): string | undefined;
	resolveHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined;
	clearCache(): void;
}

const EXPLICIT_ENV_PATTERN = /^env:([A-Z_][A-Z0-9_]*)$/i;
const SHELL_ENV_PATTERN = /^\$(?:\{([A-Z_][A-Z0-9_]*)\}|([A-Z_][A-Z0-9_]*))$/;
const COMMAND_PREFIX_PATTERN = /^cmd:([\s\S]+)$/i;

/** Resolves literal, environment-backed, and `!command` / `cmd:...` configuration values for Node hosts. */
export function createNodeConfigurationValueResolver(
	options: NodeConfigurationValueResolverOptions = {},
): NodeConfigurationValueResolver {
	const environment = options.environment ?? process.env;
	const commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
	const commandResultCache = new Map<string, string | undefined>();

	const resolveCommand = (command: string): string | undefined => {
		const cacheKey = `!${command}`;
		if (commandResultCache.has(cacheKey)) return commandResultCache.get(cacheKey);

		let result: string | undefined;
		try {
			const output = execSync(command, {
				encoding: "utf-8",
				timeout: commandTimeoutMs,
				stdio: ["ignore", "pipe", "ignore"],
			});
			result = output.trim() || undefined;
		} catch {
			result = undefined;
		}
		commandResultCache.set(cacheKey, result);
		return result;
	};

	const resolve = (value: string): string | undefined => {
		const trimmed = value.trim();
		if (!trimmed) return undefined;

		if (trimmed.startsWith("!")) return resolveCommand(trimmed.slice(1));
		const commandMatch = COMMAND_PREFIX_PATTERN.exec(trimmed);
		if (commandMatch?.[1]) return resolveCommand(commandMatch[1]);

		// 显式环境变量引用（env:VAR / $VAR / ${VAR}）未设置时必须返回 undefined，绝不把占位文本当作密钥发出。
		const explicitEnvMatch = EXPLICIT_ENV_PATTERN.exec(trimmed);
		if (explicitEnvMatch?.[1]) return environment[explicitEnvMatch[1]] || undefined;

		const shellEnvMatch = SHELL_ENV_PATTERN.exec(trimmed);
		const shellEnvName = shellEnvMatch?.[1] ?? shellEnvMatch?.[2];
		if (shellEnvName) return environment[shellEnvName] || undefined;

		return environment[trimmed] || value;
	};

	return {
		resolve,
		resolveHeaders(headers) {
			if (!headers) return undefined;
			const resolved: Record<string, string> = {};
			for (const [key, value] of Object.entries(headers)) {
				const resolvedValue = resolve(value);
				if (resolvedValue) resolved[key] = resolvedValue;
			}
			return Object.keys(resolved).length > 0 ? resolved : undefined;
		},
		clearCache() {
			commandResultCache.clear();
		},
	};
}

export const nodeConfigurationValueResolver = createNodeConfigurationValueResolver();

export function resolveNodeConfigurationValue(value: string): string | undefined {
	return nodeConfigurationValueResolver.resolve(value);
}

export function resolveNodeConfigurationHeaders(
	headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
	return nodeConfigurationValueResolver.resolveHeaders(headers);
}

export function clearNodeConfigurationValueCache(): void {
	nodeConfigurationValueResolver.clearCache();
}
