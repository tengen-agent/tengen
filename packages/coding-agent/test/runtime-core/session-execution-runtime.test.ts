import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryRuntimeSessionValueIndex, type RuntimeSessionObservationEvent } from "@tengen/runtime-core";
import type { AgentSession, ModelCallContributionContext, SessionContextRecord } from "@tengen/runtime-core/kernel";
import {
	createNodeFileToolRegistrations,
	createNodeHostSessionCommandEnvironment,
	createNodeSandboxCodingToolEnvironment,
	createTreeToolRegistration,
	type ForegroundCommandOperations,
	resolveNodeCommandToolName,
} from "@tengen/runtime-node/coding";
import { clearSessionGrants, listSessionGrants } from "@tengen/runtime-node/sandbox";
import type { CodingToolCatalogEntry } from "@tengen/runtime-tools";
import { describe, expect, it, vi } from "vitest";
import { routeReadOnlyToolsThroughExecutionRuntime } from "../../src/composition/tool-surface/runtime-tool-surface.js";
import type { CodingAgentSandboxAuthorizationPort } from "../../src/execution/sandbox/authorization-contract.js";
import { CodingAgentSessionExecutionRuntime } from "../../src/execution/session/runtime.js";
import { getShellConfig, isWindowsPowerShellShell } from "../../src/host/command-execution/shell-runtime.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../../src/host/tool-environment/node/node-session-execution-environment.js";

describe("CodingAgentSessionExecutionRuntime", () => {
	const resolvedShell = getShellConfig().shell;
	const commandToolName = resolveNodeCommandToolName(resolvedShell);
	const usesPowerShell = isWindowsPowerShellShell(resolvedShell);

	it("switches execution mode per session and reports the real busy state", async () => {
		let state: AgentSession["state"] = "idle";
		const fixture = createRuntimeFixture("session-mode");
		const controller = fixture.runtime.createExecutionController({
			get state() {
				return state;
			},
		} as unknown as AgentSession);

		expect(fixture.runtime.readRegistrations().map(({ tool }) => tool.name)).toEqual(
			expect.arrayContaining([commandToolName, "read", "write", "edit", "task_output", "task_stop"]),
		);
		expect(controller.isBusy()).toBe(false);
		state = "running";
		expect(controller.isBusy()).toBe(true);
		state = "idle";

		await controller.reconfigure({
			mode: "sandbox",
			sessionId: "session-mode",
		});

		expect(fixture.runtime.readMode()).toBe("sandbox");
		expect(fixture.runtime.readRegistrations().map(({ tool }) => tool.name)).toEqual(
			expect.arrayContaining(["read", "write", "edit", "task_output", "task_stop"]),
		);

		await controller.reconfigure({
			mode: "full-access",
			sessionId: "session-mode",
		});
		expect(fixture.runtime.readRegistrations().map(({ tool }) => tool.name)).toEqual(
			expect.arrayContaining([commandToolName, "read", "write", "edit", "task_output", "task_stop"]),
		);
		await fixture.runtime.dispose();
		expect(fixture.environmentDisposeCalls).toBe(1);
	});

	it("preserves the product model order when sandbox replaces execution tools", async () => {
		const fixture = createRuntimeFixture("session-sandbox-order", (toolName) =>
			createSourceToolEntry(toolName, "active", "1", toolName === "read" ? 100 : undefined),
		);
		const controller = fixture.runtime.createExecutionController({ state: "idle" } as unknown as AgentSession);

		try {
			await controller.reconfigure({
				mode: "sandbox",
				sessionId: "session-sandbox-order",
			});

			const readRegistration = fixture.runtime.readRegistrations().find(({ tool }) => tool.name === "read");
			expect(readRegistration).toMatchObject({
				modelOrder: 100,
				tool: { modelOrder: 100 },
			});
		} finally {
			await fixture.runtime.dispose();
		}
	});

	it("applies shared registry removal to future frames without revoking an advertised Turn tool", async () => {
		const states = new Map<string, CodingToolCatalogEntry["state"]>();
		let commandRevision = "1";
		const fixture = createRuntimeFixture("session-dynamic", (toolName) =>
			createSourceToolEntry(
				toolName,
				states.get(toolName) ?? "active",
				toolName === commandToolName ? commandRevision : "1",
			),
		);
		const signal = new AbortController().signal;
		const prepared = await fixture.runtime.feature.prepare({ signal });
		const contribution = await prepared.contribute({ signal });
		const provider = contribution.modelCallProviders?.[0];
		if (!provider) throw new Error("Expected session execution model-call provider");

		try {
			const initialTools = (await provider.contribute(modelCallContext(signal))).tools ?? [];
			expect(initialTools.map(({ name }) => name)).toEqual(
				expect.arrayContaining([commandToolName, "task_output", "task_stop"]),
			);

			states.set(commandToolName, "deactivated");
			expect((await provider.contribute(modelCallContext(signal))).tools?.map(({ name }) => name)).not.toContain(
				commandToolName,
			);
			const advertisedCommand = initialTools.find(({ name }) => name === commandToolName);
			if (!advertisedCommand) throw new Error("Expected advertised command tool");
			await expect(
				advertisedCommand.execute({
					sessionId: "session-dynamic",
					turnId: "turn-dynamic",
					toolCallId: "tool-bash",
					input: { command: usesPowerShell ? "Write-Output stable" : "printf stable" },
					signal,
				}),
			).resolves.toMatchObject({ content: expect.any(Array) });

			states.set(commandToolName, "active");
			commandRevision = "2";
			expect(fixture.runtime.ownsTool(commandToolName)).toBe(false);
			expect((await provider.contribute(modelCallContext(signal))).tools?.map(({ name }) => name)).not.toContain(
				commandToolName,
			);
		} finally {
			await prepared.dispose();
			await fixture.runtime.dispose();
		}
	});

	it("guards composition-level read-only tools only while the session is sandboxed (tengen-agent/tengen#112)", async () => {
		const home = await realpath(await mkdtemp(join(tmpdir(), "tengen-runtime-home-")));
		await mkdir(join(home, ".ssh"));
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		const fixture = createRuntimeFixture("session-read-only-guard");
		const executionRuntimes = new InMemoryRuntimeSessionValueIndex<CodingAgentSessionExecutionRuntime>();
		executionRuntimes.set("session-read-only-guard", fixture.runtime);
		let executions = 0;
		const environment = routeReadOnlyToolsThroughExecutionRuntime(
			{
				registrations: [
					{
						tool: {
							name: "ls",
							label: "ls",
							description: "ls",
							inputSchema: { type: "object" },
							execute: async () => {
								executions += 1;
								return { content: [{ type: "text", text: "listed" }] };
							},
						},
					},
				],
				dispose: () => {},
			},
			executionRuntimes,
		);
		const ls = environment.registrations[0]?.tool;
		if (!ls) throw new Error("ls registration is missing");
		const request = {
			sessionId: "session-read-only-guard",
			turnId: "turn-1",
			toolCallId: "call-1",
			input: { path: join(home, ".ssh") },
			signal: new AbortController().signal,
		};
		const controller = fixture.runtime.createExecutionController({ state: "idle" } as unknown as AgentSession);

		try {
			await ls.execute(request);
			expect(executions).toBe(1);

			await controller.reconfigure({ mode: "sandbox", sessionId: "session-read-only-guard" });
			await expect(ls.execute(request)).rejects.toThrow("sensitive sandbox deny path");
			executionRuntimes.unbind(request.sessionId, fixture.runtime);
			await expect(ls.execute(request)).rejects.toThrow(/session/i);
			expect(executions).toBe(1);
		} finally {
			vi.unstubAllEnvs();
			await fixture.runtime.dispose();
			await rm(home, { recursive: true, force: true });
		}
	});

	it.each(["dir_tree", "tree"])("%s 在沙箱中只向获准目录派发递归读取", async (name) => {
		const root = await realpath(await mkdtemp(join(import.meta.dirname, ".tree-guard-")));
		const cwd = join(root, "workspace");
		const outside = join(root, "outside");
		const sessionId = "session-tree-guard";
		const permissions: string[] = [];
		const scans: string[] = [];
		await mkdir(join(cwd, "src"), { recursive: true });
		await mkdir(join(cwd, ".ssh"));
		await mkdir(outside);
		const { runtime } = createRuntimeFixture(sessionId, undefined, cwd, {
			isAvailable: () => true,
			async request(_session, request) {
				permissions.push(request.capability);
				return "deny";
			},
		});
		const executionRuntimes = new InMemoryRuntimeSessionValueIndex<CodingAgentSessionExecutionRuntime>();
		executionRuntimes.set(sessionId, runtime);
		const registration = createTreeToolRegistration(cwd, {
			executableResolver: { resolve: async () => "fd" },
			operations: {
				exists: async () => true,
				stat: async () => ({ isDirectory: () => true }),
				async runFd(_fd, args) {
					scans.push(args.at(-1) ?? "");
					return { status: 0, stdout: "marker\n", stderr: "" };
				},
			},
		});
		const environment = routeReadOnlyToolsThroughExecutionRuntime(
			{
				registrations: [name === "tree" ? { ...registration, tool: { ...registration.tool, name } } : registration],
				dispose: () => {},
			},
			executionRuntimes,
		);
		const tree = environment.registrations[0].tool;
		const execute = (path?: string) =>
			tree.execute({
				sessionId,
				turnId: "t",
				toolCallId: "c",
				input: { path, includeFiles: false },
				signal: new AbortController().signal,
			});
		vi.stubEnv("HOME", cwd);
		vi.stubEnv("USERPROFILE", cwd);
		try {
			expect(tree.name).toBe(name);
			expect((await execute(outside)).content[0]).toMatchObject({ text: expect.stringContaining("marker") });
			const controller = runtime.createExecutionController({ state: "idle" } as unknown as AgentSession);
			await controller.reconfigure({ mode: "sandbox", sessionId });
			await execute("src");
			await expect(execute(outside)).rejects.toThrow("outside workspace root");
			await expect(execute(".ssh")).rejects.toThrow("sensitive sandbox deny path");
			await expect(execute()).rejects.toThrow("Search a narrower directory");
			await expect(execute("")).rejects.toThrow("Search a narrower directory");
			expect(permissions).toEqual(["file.read"]);
			expect(scans).toEqual([outside, join(cwd, "src")]);
		} finally {
			vi.unstubAllEnvs();
			environment.dispose();
			await runtime.dispose();
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each(["fuzzy", "space", "deny", "link", "path", "options", "missing", "created"])(
		"dir_tree 不按未纠正路径、迟到的目标或修改过的参数执行：%s",
		async (change) => {
			const root = await realpath(await mkdtemp(join(import.meta.dirname, ".tree-approval-")));
			const cwd = join(root, "workspace");
			const outside = join(root, "external");
			const alias = join(cwd, "two words");
			const sessionId = `tree-approval-${change}`;
			const scans: string[] = [];
			const targets: string[] = [];
			const link = (path: string) => symlink(path, alias, process.platform === "win32" ? "junction" : "dir");
			await mkdir(cwd);
			await mkdir(outside);
			await link(outside);
			const input = {
				path:
					change === "fuzzy"
						? "twowords"
						: change === "space"
							? "two\u00a0words"
							: change === "missing" || change === "created"
								? join(outside, "new")
								: alias,
				includeFiles: false,
				ignore: ["ignored"],
			};
			const { runtime } = createRuntimeFixture(sessionId, undefined, cwd, {
				isAvailable: () => true,
				async request(_session, request) {
					targets.push(request.resolvedTarget);
					if (change === "link" || change === "deny") {
						await unlink(alias);
						await link(cwd);
					}
					if (change === "created") await mkdir(input.path);
					if (change === "path") input.path = cwd;
					if (change === "options") input.ignore.length = 0;
					return ["fuzzy", "space", "deny", "missing"].includes(change) ? "deny" : "allow_session";
				},
			});
			const index = new InMemoryRuntimeSessionValueIndex<CodingAgentSessionExecutionRuntime>();
			index.set(sessionId, runtime);
			const registration = createTreeToolRegistration(cwd, {
				executableResolver: { resolve: async () => "fd" },
				operations: {
					exists: existsSync,
					stat: statSync,
					async runFd(_fd, args) {
						scans.push(args.at(-1) ?? "");
						return { status: 0, stdout: "marker\n", stderr: "" };
					},
				},
			});
			const environment = routeReadOnlyToolsThroughExecutionRuntime(
				{ registrations: [registration], dispose() {} },
				index,
			);
			try {
				const controller = runtime.createExecutionController({ state: "idle" } as unknown as AgentSession);
				await controller.reconfigure({ mode: "sandbox", sessionId });
				const request = { sessionId, turnId: "t", toolCallId: "c", input, signal: new AbortController().signal };
				await expect(environment.registrations[0].tool.execute(request)).rejects.toThrow();
				expect(targets).toEqual([outside]);
				expect(scans).toEqual([]);
				expect(listSessionGrants(sessionId)).toEqual([]);
			} finally {
				clearSessionGrants(sessionId);
				environment.dispose();
				await runtime.dispose();
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it("isolates background tasks and publishes session observations plus model-visible notifications", async () => {
		const first = createRuntimeFixture("session-first");
		const second = createRuntimeFixture("session-second");
		const command = usesPowerShell ? "Write-Output done" : "true";

		try {
			const tools = first.runtime.readAvailableTools();
			const launch = tools.get(commandToolName);
			if (!launch) throw new Error("Missing command");
			const request = {
				sessionId: "session-first",
				turnId: "t",
				toolCallId: "c",
				signal: new AbortController().signal,
			};
			expect(() => first.runtime.backgroundService.spawn({ command, cwd: process.cwd(), env: {} })).toThrow(
				/denied/,
			);
			const launched = await launch.execute({ ...request, input: { command, run_in_background: true } });
			expect(launched.details).toMatchObject({ backgroundTaskId: "b1" });
			const [task] = first.runtime.backgroundService.list();
			expect(task.id).toBe("b1");
			for (const name of ["task_output", "task_stop"]) {
				const control = tools.get(name);
				if (!control) throw new Error(`Missing ${name}`);
				await expect(
					control.execute({ ...request, sessionId: "session-second", input: { task_id: task.id } }),
				).rejects.toThrow(/session/i);
			}
			expect(first.runtime.backgroundService.list()).toHaveLength(1);
			expect(second.runtime.backgroundService.list()).toEqual([]);

			const result = await first.runtime.backgroundService.wait(task.id, { maxMs: 5_000 });
			expect(result.stillRunning).toBe(false);
			expect(result.snapshot.status).toBe("completed");
			expect(
				first.observations.some(
					(event) =>
						event.type === "session.extension" &&
						event.extensionId === "coding-agent.background-work" &&
						event.event === "tasks.changed",
				),
			).toBe(true);
			expect(second.observations).toEqual([]);
			expect(first.records).toEqual([
				expect.objectContaining({
					type: "task-notification",
					modelVisible: true,
					display: true,
				}),
			]);
			expect(second.records).toEqual([]);
		} finally {
			await Promise.all([first.runtime.dispose(), second.runtime.dispose()]);
		}
	});

	it.each(["bash", "shell"])(
		"keeps the command slot selected as %s across full-access and sandbox switches",
		async (selected) => {
			const states = new Map<string, CodingToolCatalogEntry["state"]>();
			const executedSandboxCommands: string[] = [];
			const commandEnvironment = createNodeHostSessionCommandEnvironment({
				cwd: process.cwd(),
				resolveShell: () => ({ executable: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"] }),
			});
			const runtime = new CodingAgentSessionExecutionRuntime({
				cwd: process.cwd(),
				sandboxAuthorization: DENY_SANDBOX_AUTHORIZATION,
				environment: {
					registrations: [
						...createNodeFileToolRegistrations({
							cwd: process.cwd(),
							editPathPolicy: { getRejectionReason: () => undefined },
							writePathPolicy: { getRejectionReason: () => undefined },
						}),
						...commandEnvironment.registrations,
					],
					backgroundService: commandEnvironment.backgroundService,
					sandbox: {
						createToolSet: () =>
							createNodeSandboxCodingToolEnvironment({
								cwd: process.cwd(),
								platform: "win32",
								commandOperations: {
									async exec(command, _cwd, options) {
										executedSandboxCommands.push(command);
										options.onData(Buffer.from("sandbox-ok"));
										return { exitCode: 0 };
									},
								},
								editPathPolicy: { getRejectionReason: () => undefined },
								writePathPolicy: { getRejectionReason: () => undefined },
							}),
					},
					dispose: () => commandEnvironment.dispose(),
				},
				activation: {
					mode: "explicit",
					toolNames: [selected, "read", "write", "edit", "task_output", "task_stop"],
				},
				readSessionId: () => "session-win-switch",
				resolveToolEntry: (toolName) =>
					toolName === "shell"
						? undefined
						: createSourceToolEntry(
								toolName,
								states.get(toolName) ?? "active",
								"1",
								toolName === "bash" ? 200 : undefined,
							),
				resourceContext: {
					operation: "create",
					contextAppender: { append() {} },
					async deliverAsyncContext() {},
					abortCurrentRun() {},
					async reportObservation() {},
				},
			});
			const controller = runtime.createExecutionController({ state: "idle" } as unknown as AgentSession);
			const signal = new AbortController().signal;
			const prepared = await runtime.feature.prepare({ signal });
			const contribution = await prepared.contribute({ signal });
			const provider = contribution.modelCallProviders?.[0];
			if (!provider) throw new Error("Expected session execution model-call provider");

			try {
				const fullAccessTools = (await provider.contribute(modelCallContext(signal))).tools ?? [];
				expect(fullAccessTools.map(({ name }) => name)).toContain("bash");
				expect(fullAccessTools.map(({ name }) => name)).not.toContain("shell");

				await controller.reconfigure({ mode: "sandbox", sessionId: "session-win-switch" });

				const sandboxTools = (await provider.contribute(modelCallContext(signal))).tools ?? [];
				const sandboxShell = sandboxTools.find(({ name }) => name === "shell");
				expect(sandboxShell).toBeDefined();
				expect(sandboxShell?.modelOrder).toBe(200);
				expect(sandboxTools.map(({ name }) => name)).not.toContain("bash");
				expect(runtime.ownsTool("shell")).toBe(true);
				await expect(
					sandboxShell!.execute({
						sessionId: "session-win-switch",
						turnId: "turn-sandbox",
						toolCallId: "tool-shell",
						input: { command: "Write-Output sandbox-ok" },
						signal,
					}),
				).resolves.toMatchObject({ content: [{ type: "text", text: "sandbox-ok" }] });
				expect(executedSandboxCommands).toEqual(["Write-Output sandbox-ok"]);

				states.set("bash", "deactivated");
				expect((await provider.contribute(modelCallContext(signal))).tools?.map(({ name }) => name)).not.toContain(
					"shell",
				);

				states.set("bash", "active");
				await controller.reconfigure({ mode: "full-access", sessionId: "session-win-switch" });
				const restoredTools = (await provider.contribute(modelCallContext(signal))).tools ?? [];
				expect(restoredTools.map(({ name }) => name)).toContain("bash");
				expect(restoredTools.map(({ name }) => name)).not.toContain("shell");
			} finally {
				await prepared.dispose();
				await runtime.dispose();
			}
		},
	);

	it("does not expose sandbox shell when explicit activation omits command tools", async () => {
		const commandEnvironment = createNodeHostSessionCommandEnvironment({
			cwd: process.cwd(),
			resolveShell: () => ({ executable: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"] }),
		});
		const runtime = new CodingAgentSessionExecutionRuntime({
			cwd: process.cwd(),
			sandboxAuthorization: DENY_SANDBOX_AUTHORIZATION,
			environment: {
				registrations: [
					...createNodeFileToolRegistrations({
						cwd: process.cwd(),
						editPathPolicy: { getRejectionReason: () => undefined },
						writePathPolicy: { getRejectionReason: () => undefined },
					}),
					...commandEnvironment.registrations,
				],
				backgroundService: commandEnvironment.backgroundService,
				sandbox: {
					createToolSet: () =>
						createNodeSandboxCodingToolEnvironment({
							cwd: process.cwd(),
							platform: "win32",
							commandOperations: {
								async exec() {
									return { exitCode: 0 };
								},
							},
							editPathPolicy: { getRejectionReason: () => undefined },
							writePathPolicy: { getRejectionReason: () => undefined },
						}),
				},
				dispose: () => commandEnvironment.dispose(),
			},
			activation: { mode: "explicit", toolNames: ["read"] },
			readSessionId: () => "session-no-cmd",
			resourceContext: {
				operation: "create",
				contextAppender: { append() {} },
				async deliverAsyncContext() {},
				abortCurrentRun() {},
				async reportObservation() {},
			},
		});
		const controller = runtime.createExecutionController({ state: "idle" } as unknown as AgentSession);
		const signal = new AbortController().signal;
		const prepared = await runtime.feature.prepare({ signal });
		const contribution = await prepared.contribute({ signal });
		const provider = contribution.modelCallProviders?.[0];
		if (!provider) throw new Error("Expected session execution model-call provider");

		try {
			await controller.reconfigure({ mode: "sandbox", sessionId: "session-no-cmd" });
			const sandboxTools = (await provider.contribute(modelCallContext(signal))).tools ?? [];
			expect(sandboxTools.map(({ name }) => name)).toEqual(["read"]);
		} finally {
			await prepared.dispose();
			await runtime.dispose();
		}
	});
});

function createRuntimeFixture(
	sessionId: string,
	resolveToolEntry?: (toolName: string) => CodingToolCatalogEntry | undefined,
	cwd = process.cwd(),
	sandboxAuthorization: CodingAgentSandboxAuthorizationPort = DENY_SANDBOX_AUTHORIZATION,
): {
	readonly runtime: CodingAgentSessionExecutionRuntime;
	readonly observations: RuntimeSessionObservationEvent[];
	readonly records: SessionContextRecord[];
	readonly asyncDeliveries: number;
	readonly environmentDisposeCalls: number;
} {
	const observations: RuntimeSessionObservationEvent[] = [];
	const records: SessionContextRecord[] = [];
	let asyncDeliveries = 0;
	let environmentDisposeCalls = 0;
	const environment = createCodingAgentNodeSessionExecutionEnvironment({
		sessionId,
		cwd,
		scenario: "cli",
	});
	const sandboxCommandOperations: ForegroundCommandOperations = {
		async exec(_command, _cwd, options) {
			options.onData(Buffer.from("ok"));
			return { exitCode: 0 };
		},
	};
	const runtime = new CodingAgentSessionExecutionRuntime({
		cwd,
		sandboxAuthorization,
		environment: {
			...environment,
			sandbox: {
				createToolSet: () =>
					createNodeSandboxCodingToolEnvironment({
						cwd,
						platform: "linux",
						commandOperations: sandboxCommandOperations,
						editPathPolicy: { getRejectionReason: () => undefined },
						writePathPolicy: { getRejectionReason: () => undefined },
					}),
			},
			dispose: async () => {
				environmentDisposeCalls += 1;
				await environment.dispose();
			},
		},
		activation: {
			mode: "explicit",
			toolNames: ["bash", "shell", "read", "write", "edit", "task_output", "task_stop"],
		},
		readSessionId: () => sessionId,
		resolveToolEntry,
		resourceContext: {
			operation: "create",
			contextAppender: {
				append: (next) => {
					records.push(...next);
				},
			},
			async deliverAsyncContext(next) {
				asyncDeliveries += 1;
				records.push(...next);
			},
			abortCurrentRun() {},
			async reportObservation(observation) {
				observations.push(observation);
			},
		},
	});
	return {
		runtime,
		observations,
		records,
		get asyncDeliveries() {
			return asyncDeliveries;
		},
		get environmentDisposeCalls() {
			return environmentDisposeCalls;
		},
	};
}

const DENY_SANDBOX_AUTHORIZATION: CodingAgentSandboxAuthorizationPort = {
	isAvailable: () => false,
	request: async () => "deny",
};

function createSourceToolEntry(
	toolName: string,
	state: CodingToolCatalogEntry["state"],
	revision: string,
	modelOrder?: number,
): CodingToolCatalogEntry {
	return {
		binding: {
			sourceId: "shared-tools",
			capabilityId: toolName,
			revision,
		},
		registration: {
			...(modelOrder !== undefined ? { modelOrder } : {}),
			tool: {
				name: toolName,
				label: toolName,
				description: toolName,
				...(modelOrder !== undefined ? { modelOrder } : {}),
				inputSchema: { type: "object" },
				execute: async () => ({ content: [] }),
			},
		},
		state,
	};
}

function modelCallContext(signal: AbortSignal): ModelCallContributionContext {
	return {
		sessionId: "session-dynamic",
		turnId: "turn-dynamic",
		signal,
	};
}
