import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { SandboxSessionGrantEntry } from "@tengen/runtime-core/sandbox";
import type { NodeSandboxHost } from "../../sandbox/node-sandbox-host.js";
import { resolveCommandExecutionContext } from "../shared/command-execution-context.js";

// shell 许可授予目录。不能把审批期间被替换、指向别处或无法核实的目录挂入沙箱。
function identity(root: string) {
	const stat = lstatSync(root, { bigint: true });
	if (!stat.isDirectory() || !stat.ino || realpathSync.native(root) !== resolve(root)) throw denied();
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
function denied() {
	return new Error("Access denied by sandbox: command authorization changed");
}

export function bindSandboxCommand(host: NodeSandboxHost, cwd: string, commandPrefix?: string) {
	const grants = new WeakMap<SandboxSessionGrantEntry, string>();
	const permits = new AsyncLocalStorage<(command: string) => () => void>();
	const operations: NodeSandboxHost["commandOperations"] = {
		async exec(command, directory, options) {
			options.signal?.throwIfAborted();
			const bind = permits.getStore();
			if (directory !== cwd || !bind) throw denied();
			// 只有最终 spawn 检查才可发布 allow_session；平台准备失败不得留下许可。
			const beforeSpawn = bind(command);
			return host.commandOperations.exec(command, directory, { ...options, beforeSpawn });
		},
	};
	const findSessionGrant: NodeSandboxHost["findSessionGrant"] = (id, request) => {
		const entry = host.findSessionGrant(id, request);
		if (!entry || request.toolName !== "shell") return entry;
		return grants.get(entry) === identity(entry.grantRoot) ? entry : undefined;
	};
	const addSessionGrant: NodeSandboxHost["addSessionGrant"] = (id, request) => {
		const entry = host.addSessionGrant(id, request);
		if (request.toolName === "shell") grants.set(entry, identity(entry.grantRoot));
		return entry;
	};
	return {
		commandOperations: operations,
		findSessionGrant,
		addSessionGrant,
		prepareCommand(raw: string) {
			const { command } = resolveCommandExecutionContext(raw, cwd, {
				commandPrefix,
				environment: () => ({}),
			}).spawnContext;
			const workspace = realpathSync.native(cwd);
			const workspaceId = identity(workspace);
			const roots = host
				.collectShellWritePermissionRequests(command, cwd)
				.flatMap(({ grantRoot }) => (grantRoot ? [{ root: grantRoot, identity: identity(grantRoot) }] : []));
			let used = false;
			return {
				command,
				async run<T>(execute: () => Promise<T>, revalidate: () => boolean) {
					if (used) throw denied();
					used = true;
					let live = true;
					let claimed = false;
					try {
						return await permits.run((actual) => {
							if (!live || claimed || actual !== command) throw denied();
							claimed = true;
							let checked = false;
							return () => {
								if (checked) throw denied();
								checked = true;
								if (
									!live ||
									realpathSync.native(cwd) !== workspace ||
									identity(workspace) !== workspaceId ||
									!roots.every((entry) => identity(entry.root) === entry.identity) ||
									!revalidate()
								)
									throw denied();
							};
						}, execute);
					} finally {
						live = false;
					}
				},
			};
		},
	};
}
