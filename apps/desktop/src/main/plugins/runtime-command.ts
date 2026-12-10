import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { getRuntimeManager } from "../runtimes/manager.js";

/** Resolve local, logical tool names after command permissions have been checked. */
export async function prepareLocalRuntimeCommand(file: string, args: string[], env?: Record<string, string>) {
	// Explicit toolchain environments belong to the project, not to Desktop's defaults.
	if (env && Object.keys(env).some((key) => /^(PATH|VIRTUAL_ENV|PYTHONHOME)$/i.test(key))) return { file, args };
	if (file === "python" || file === "python3" || file === "pip" || file === "pip3") {
		return {
			file: await getRuntimeManager().getExecutable("python"),
			args: file.startsWith("pip") ? ["-m", "pip", ...args] : args,
		};
	}
	if (file === "node" || file === "npm" || file === "npx") {
		const node = await getRuntimeManager().getExecutable("node");
		if (file === "node") return { file: node, args };
		const bin = dirname(node);
		const cli = [
			join(bin, "node_modules", "npm", "bin", `${file}-cli.js`),
			join(bin, "..", "lib", "node_modules", "npm", "bin", `${file}-cli.js`),
		].find(existsSync);
		if (cli) return { file: node, args: [cli, ...args] };
	}
	return { file, args };
}
