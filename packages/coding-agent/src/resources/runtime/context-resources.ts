import chalk from "chalk";
import { CONFIG_DIR_NAME } from "../../identity.js";
import type { ResourceAccessPort } from "../contracts/resource-access.js";

export async function resolvePromptInput(
	access: ResourceAccessPort,
	input: string | undefined,
	description: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!input) return undefined;
	if (!(await access.files.stat(input, { signal }))) return input;
	try {
		return await access.files.readText(input, { signal });
	} catch (error) {
		signal?.throwIfAborted();
		console.error(chalk.yellow(`Warning: Could not read ${description} file ${input}: ${error}`));
		return input;
	}
}

const INSTRUCTION_FILENAME = "AGENTS.md";
const FALLBACK_USER_AGENTS_DIR_NAME = ".agents";

async function loadInstructionFileFromDir(
	access: ResourceAccessPort,
	dir: string,
	signal?: AbortSignal,
): Promise<{ found: boolean; file?: { path: string; content: string } }> {
	const filePath = access.paths.join(dir, INSTRUCTION_FILENAME);
	if (!(await access.files.stat(filePath, { signal }))) return { found: false };
	try {
		return {
			found: true,
			file: { path: filePath, content: await access.files.readText(filePath, { signal }) },
		};
	} catch (error) {
		signal?.throwIfAborted();
		console.error(chalk.yellow(`Warning: Could not read ${filePath}: ${error}`));
		return { found: true };
	}
}

export async function loadProjectContextFiles(
	access: ResourceAccessPort,
	cwd: string | undefined,
	agentDir: string,
	signal?: AbortSignal,
): Promise<Array<{ path: string; content: string }>> {
	const files: Array<{ path: string; content: string }> = [];
	const seen = new Set<string>();
	const resolvedAgentDir = access.paths.resolve(agentDir);
	// 用户级规范优先读 agentDir（默认 ~/.tengen/agent）；未找到时再回退 ~/.agents。
	// 若 agentDir 已有 AGENTS.md 但读取失败，不再静默回退到另一份规范。
	const primaryGlobal = await loadInstructionFileFromDir(access, resolvedAgentDir, signal);
	if (primaryGlobal.found) {
		seen.add(access.paths.join(resolvedAgentDir, INSTRUCTION_FILENAME));
		if (primaryGlobal.file) files.push(primaryGlobal.file);
	} else {
		const fallbackGlobalDir = access.paths.resolve(
			access.paths.join(access.paths.homeDirectory(), FALLBACK_USER_AGENTS_DIR_NAME),
		);
		const fallbackGlobal = await loadInstructionFileFromDir(access, fallbackGlobalDir, signal);
		if (fallbackGlobal.found) {
			seen.add(access.paths.join(fallbackGlobalDir, INSTRUCTION_FILENAME));
			if (fallbackGlobal.file) files.push(fallbackGlobal.file);
		}
	}
	if (cwd === undefined) return files;
	const ancestors: Array<{ path: string; content: string }> = [];
	let currentDir = access.paths.resolve(cwd);
	while (true) {
		const candidatePath = access.paths.join(currentDir, INSTRUCTION_FILENAME);
		if (!seen.has(candidatePath)) {
			const loaded = await loadInstructionFileFromDir(access, currentDir, signal);
			if (loaded.found) {
				seen.add(candidatePath);
				if (loaded.file) ancestors.unshift(loaded.file);
			}
		}
		const parentDir = access.paths.dirname(currentDir);
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}
	files.push(...ancestors);
	return files;
}

export async function discoverPromptFile(
	access: ResourceAccessPort,
	cwd: string | undefined,
	agentDir: string,
	filename: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (cwd !== undefined) {
		const projectPath = access.paths.join(cwd, CONFIG_DIR_NAME, filename);
		if (await access.files.stat(projectPath, { signal })) return projectPath;
	}
	const globalPath = access.paths.join(agentDir, filename);
	return (await access.files.stat(globalPath, { signal })) ? globalPath : undefined;
}
