import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	RuntimeConfigurationCenter,
	RuntimeConfigurationSnapshotCoordinator,
	type RuntimeConfigurationSnapshotSource,
} from "@tengen/runtime-core/configuration";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import type {
	SandboxPermissionDecision,
	SandboxPermissionRequest,
	SandboxShellGrant,
} from "@tengen/runtime-core/sandbox";
import {
	type CodingToolRegistration,
	createNodeFileReadSession,
	createNodeSandboxCodingToolEnvironment,
	type ForegroundCommandOperations,
} from "@tengen/runtime-node/coding";
import {
	clearSessionGrants,
	getSandboxShellGrant,
	type NodeSandboxPlatform,
	setSandboxSessionReadRootResolver,
} from "@tengen/runtime-node/sandbox";
import { CODING_IMAGE_CONFIGURATION, InMemoryCodingToolRegistry } from "@tengen/runtime-tools";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CodingAgentSandboxAuthorizationPort } from "../../src/execution/sandbox/authorization-contract.js";
import { createCodingAgentSandboxTools } from "../../src/execution/sandbox/tool-registrations.js";
import { ALL_SCENARIOS } from "../../src/profiles/index.js";
import { declareCodingAgentPlatformTools } from "../../src/tool-policy/platform-tool-declarations.js";

const SESSION_IDS = [
	"sandbox-read-session",
	"sandbox-concurrent-read-session",
	"sandbox-deny-session",
	"sandbox-shell-session",
	"sandbox-sibling-session",
] as const;

afterEach(() => {
	for (const sessionId of SESSION_IDS) clearSessionGrants(sessionId);
	setSandboxSessionReadRootResolver(undefined);
});

describe("Coding Agent sandbox tool registrations", () => {
	it.each([
		{ platform: "linux" as const, commandToolName: "bash" },
		{ platform: "darwin" as const, commandToolName: "bash" },
		{ platform: "win32" as const, commandToolName: "shell" },
	])("assembles native tool registrations for $platform", async ({ platform, commandToolName }) => {
		const cwd = await mkdtemp(join(tmpdir(), "tengen-sandbox-tools-"));
		try {
			const registrations = createRegistrations({ cwd, platform, decision: "deny" });
			const declarations = declareCodingAgentPlatformTools(registrations);

			expect(
				declarations.map((registration) => ({
					name: registration.tool.name,
					category: registration.category,
					scopeUse: registration.scopeUse,
				})),
			).toEqual([
				{ name: "read", category: "core", scopeUse: ALL_SCENARIOS },
				{ name: "write", category: "core", scopeUse: ALL_SCENARIOS },
				{ name: "edit", category: "core", scopeUse: ALL_SCENARIOS },
				{ name: commandToolName, category: "core", scopeUse: ALL_SCENARIOS },
			]);
			for (const registration of registrations) {
				expect(registration.tool.inputSchema).toMatchObject({ type: "object" });
				expect(registration.tool.description.length).toBeGreaterThan(0);
			}
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("routes outside-workspace read grants through the product authorization port and caches session grants", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "tengen-sandbox-workspace-"));
		const outsideRoot = await mkdtemp(join(tmpdir(), "tengen-sandbox-outside-"));
		const outsidePath = join(outsideRoot, "outside.txt");
		await writeFile(outsidePath, "outside content", "utf8");
		const prompts: RecordedAuthorizationRequest[] = [];
		try {
			const registrations = createRegistrations({
				cwd,
				platform: "win32",
				decision: "allow_session",
				sessionId: "sandbox-read-session",
				prompts,
			});
			const readTool = requireTool(registrations, "read");

			const first = await readTool.execute(createRequest("sandbox-read-session", { path: outsidePath }));
			const second = await readTool.execute(createRequest("sandbox-read-session", { path: outsidePath }));

			expect(first.content).toEqual(second.content);
			expect(first.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("outside content") });
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toMatchObject({
				toolName: "read",
				capability: "file.read",
				target: outsidePath,
				sensitive: false,
			});
		} finally {
			await rm(cwd, { recursive: true, force: true });
			await rm(outsideRoot, { recursive: true, force: true });
		}
	});

	it("配置重绑后实际执行的 read 依旧受沙箱约束，允许工作区内文件并拒绝越界", async () => {
		const dir = await mkdtemp(join(import.meta.dirname, ".sandbox-bound-"));
		const cwd = join(dir, "workspace");
		const center = new RuntimeConfigurationCenter();
		try {
			await mkdir(cwd);
			await writeFile(join(cwd, "inside.txt"), "inside");
			const outside = join(dir, "outside.txt");
			await writeFile(outside, "outside");
			center.definitions.upsert({
				source: { id: "runtime-tools", revision: "1" },
				definition: CODING_IMAGE_CONFIGURATION,
			});
			const prompts: RecordedAuthorizationRequest[] = [];
			const sessionId = "sandbox-deny-session";
			const readSession = createNodeFileReadSession({ cwd, sessionId });
			onTestFinished(() => readSession.dispose());
			const registry = new InMemoryCodingToolRegistry(
				createRegistrations({
					cwd,
					platform: "linux",
					decision: "deny",
					sessionId,
					prompts,
					readSession,
					configurationSource: new RuntimeConfigurationSnapshotCoordinator(center),
				}),
			);
			const lease = registry.acquireSnapshot({
				sessionId,
				operationId: "turn-1",
				reason: "turn",
				signal: new AbortController().signal,
			});
			try {
				const read = requireTool(lease.snapshot.registrations, "read");
				expect((await read.execute(createRequest(sessionId, { path: "inside.txt" }))).content).toEqual([
					{ type: "text", text: "1:inside" },
				]);
				await expect(read.execute(createRequest(sessionId, { path: outside }))).rejects.toThrow(
					"outside workspace root",
				);
				await expect(read.execute(createRequest(sessionId, { path: "missing.txt" }))).rejects.toMatchObject({
					details: { code: "read_file_not_found", retryable: false },
				});
				await expect(read.execute(createRequest(sessionId, { path: "../missing.txt" }))).rejects.toMatchObject({
					message: expect.stringContaining("outside workspace root"),
					details: { code: "read_permission_denied", retryable: false },
				});
				expect(prompts).toMatchObject([{ sessionId, capability: "file.read", target: outside }]);
			} finally {
				await lease.release();
			}
		} finally {
			await center.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("preserves the existing outside-workspace denial error", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "tengen-sandbox-deny-workspace-"));
		const outsideRoot = await mkdtemp(join(tmpdir(), "tengen-sandbox-deny-outside-"));
		try {
			const readTool = requireTool(
				createRegistrations({
					cwd,
					platform: "linux",
					decision: "deny",
					sessionId: "sandbox-deny-session",
				}),
				"read",
			);

			await expect(
				readTool.execute(createRequest("sandbox-deny-session", { path: join(outsideRoot, "missing.txt") })),
			).rejects.toThrow('is outside workspace root for tool "read"');
		} finally {
			await rm(cwd, { recursive: true, force: true });
			await rm(outsideRoot, { recursive: true, force: true });
		}
	});

	it("applies an outside-write grant while forwarding command timeout, signal and output", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "tengen-sandbox-shell-"));
		const outsidePath = join(dirname(tmpdir()), `tengen-sandbox-contract-${Date.now()}`, "result.txt").replaceAll(
			"\\",
			"/",
		);
		const prompts: RecordedAuthorizationRequest[] = [];
		let activeGrant: SandboxShellGrant | undefined;
		let capturedTimeout: number | undefined;
		let capturedSignal: AbortSignal | undefined;
		const commandOperations: ForegroundCommandOperations = {
			async exec(_command, operationCwd, options) {
				activeGrant = getSandboxShellGrant(operationCwd);
				capturedTimeout = options.timeout;
				capturedSignal = options.signal;
				options.onData(Buffer.from("sandbox output"));
				return { exitCode: 0 };
			},
		};
		try {
			const shellTool = requireTool(
				createRegistrations({
					cwd,
					platform: "win32",
					decision: "allow_once",
					sessionId: "sandbox-shell-session",
					prompts,
					commandOperations,
				}),
				"shell",
			);
			const signal = new AbortController().signal;

			const result = await shellTool.execute(
				createRequest("sandbox-shell-session", { command: `echo ok > "${outsidePath}"`, timeout: 7 }, signal),
			);

			expect(result.content).toEqual([{ type: "text", text: "sandbox output" }]);
			expect(capturedTimeout).toBe(7);
			expect(capturedSignal).toBe(signal);
			expect(prompts).toHaveLength(1);
			const grantRoot = prompts[0]?.grantRoot;
			expect(grantRoot).toBeDefined();
			expect(activeGrant?.allowReadRoots).toContain(grantRoot);
			expect(activeGrant?.allowWriteRoots).toContain(grantRoot);
			expect(prompts[0]).toMatchObject({
				toolName: "shell",
				capability: "file.write",
				target: outsidePath,
				command: `echo ok > "${outsidePath}"`,
			});
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
});

describe("session read roots (sibling projects, ADR-0159)", () => {
	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}

	async function setup(withReadSession = false) {
		const cwd = await mkdtemp(join(tmpdir(), "tengen-sibling-cwd-"));
		const sibling = await mkdtemp(join(tmpdir(), "tengen-sibling-project-"));
		const outside = await mkdtemp(join(tmpdir(), "tengen-sibling-outside-"));
		await mkdir(join(sibling, "docs"), { recursive: true });
		await writeFile(join(sibling, "docs", "guide.md"), "sibling guide", "utf8");
		await writeFile(join(outside, "secret.txt"), "outside secret", "utf8");
		const prompts: RecordedAuthorizationRequest[] = [];
		const sessionId = "sandbox-sibling-session";
		const readSession = withReadSession ? createNodeFileReadSession({ cwd, sessionId }) : undefined;
		const registrations = createRegistrations({
			cwd,
			platform: "win32",
			decision: "deny",
			sessionId,
			readSession,
			prompts,
		});
		const cleanup = async () => {
			readSession?.dispose();
			await Promise.all([cwd, sibling, outside].map((path) => rm(path, { recursive: true, force: true })));
		};
		return { cwd, sibling, outside, prompts, registrations, cleanup };
	}

	it("reads inside a sibling root without asking", async () => {
		const ctx = await setup();
		try {
			setSandboxSessionReadRootResolver((sessionId) =>
				sessionId === "sandbox-sibling-session" ? [ctx.sibling] : [],
			);
			const result = await requireTool(ctx.registrations, "read").execute(
				createRequest("sandbox-sibling-session", { path: join(ctx.sibling, "docs", "guide.md") }),
			);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("sibling guide") });
			expect(ctx.prompts).toEqual([]);
		} finally {
			await ctx.cleanup();
		}
	});

	it("still asks before writing into a sibling root", async () => {
		const ctx = await setup();
		try {
			setSandboxSessionReadRootResolver(() => [ctx.sibling]);
			await expect(
				requireTool(ctx.registrations, "write").execute(
					createRequest("sandbox-sibling-session", { path: join(ctx.sibling, "new.md"), content: "x" }),
				),
			).rejects.toThrow(/outside workspace root/);
			expect(ctx.prompts).toHaveLength(1);
			expect(ctx.prompts[0]).toMatchObject({ toolName: "write", capability: "file.write" });
		} finally {
			await ctx.cleanup();
		}
	});

	it("asks for paths outside every sibling root", async () => {
		const ctx = await setup();
		try {
			setSandboxSessionReadRootResolver(() => [ctx.sibling]);
			await expect(
				requireTool(ctx.registrations, "read").execute(
					createRequest("sandbox-sibling-session", { path: join(ctx.outside, "secret.txt") }),
				),
			).rejects.toThrow(/outside workspace root/);
			expect(ctx.prompts).toHaveLength(1);
		} finally {
			await ctx.cleanup();
		}
	});

	it("does not follow a symlink inside a sibling root to a path outside it", async () => {
		const ctx = await setup();
		try {
			await symlink(join(ctx.outside, "secret.txt"), join(ctx.sibling, "link.txt"));
			setSandboxSessionReadRootResolver(() => [ctx.sibling]);
			await expect(
				requireTool(ctx.registrations, "read").execute(
					createRequest("sandbox-sibling-session", { path: join(ctx.sibling, "link.txt") }),
				),
			).rejects.toThrow(/outside workspace root/);
			expect(ctx.prompts).toHaveLength(1);
		} finally {
			await ctx.cleanup();
		}
	});

	it("matches a sibling root given through a symlinked path", async () => {
		const ctx = await setup();
		const alias = join(ctx.outside, "alias");
		try {
			await symlink(ctx.sibling, alias);
			setSandboxSessionReadRootResolver(() => [alias]);
			const result = await requireTool(ctx.registrations, "read").execute(
				createRequest("sandbox-sibling-session", { path: join(ctx.sibling, "docs", "guide.md") }),
			);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("sibling guide") });
			expect(ctx.prompts).toEqual([]);
		} finally {
			await ctx.cleanup();
		}
	});

	it.each([
		{ name: "the resolver throws", resolver: () => Promise.reject(new Error("boom")) },
		{ name: "the resolver returns relative roots", resolver: () => ["relative/project"] },
		{ name: "no resolver is installed", resolver: undefined },
	])("falls back to the authorization prompt when $name", async ({ resolver }) => {
		const ctx = await setup();
		try {
			setSandboxSessionReadRootResolver(resolver);
			await expect(
				requireTool(ctx.registrations, "read").execute(
					createRequest("sandbox-sibling-session", { path: join(ctx.sibling, "docs", "guide.md") }),
				),
			).rejects.toThrow(/outside workspace root/);
			expect(ctx.prompts).toHaveLength(1);
		} finally {
			await ctx.cleanup();
		}
	});

	it("re-evaluates roots on every read so a removed sibling is asked for again", async () => {
		const ctx = await setup();
		try {
			let roots: string[] = [ctx.sibling];
			setSandboxSessionReadRootResolver(() => roots);
			const read = requireTool(ctx.registrations, "read");
			const path = join(ctx.sibling, "docs", "guide.md");
			await read.execute(createRequest("sandbox-sibling-session", { path }));
			roots = [];
			await expect(read.execute(createRequest("sandbox-sibling-session", { path }))).rejects.toThrow(
				/outside workspace root/,
			);
			expect(ctx.prompts).toHaveLength(1);
		} finally {
			await ctx.cleanup();
		}
	});

	it("首次查询额外可读根时可立即取消，查询迟到不触发审批", async () => {
		const ctx = await setup(true);
		onTestFinished(ctx.cleanup);
		const read = requireTool(ctx.registrations, "read");
		const started = deferred<void>();
		const roots = deferred<readonly string[]>();
		setSandboxSessionReadRootResolver(() => {
			started.resolve();
			return roots.promise;
		});
		const controller = new AbortController();
		const path = join(ctx.sibling, "docs", "guide.md");
		const result = read
			.execute(createRequest("sandbox-sibling-session", { path }, controller.signal))
			.catch((error: unknown) => error);
		await started.promise;
		controller.abort();
		try {
			const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve("pending")));
			expect(await Promise.race([result, nextTurn])).toBe(controller.signal.reason);
		} finally {
			roots.resolve([]);
			await result;
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(ctx.prompts).toEqual([]);
	});

	it("等待同会话审批的读取可立即取消，后续读取仍串行复核授权和撤权", async () => {
		const dir = await mkdtemp(join(import.meta.dirname, ".sandbox-queue-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const cwd = join(dir, "workspace");
		await mkdir(cwd);
		const path = join(dir, "shared.txt");
		await writeFile(path, "shared");
		const sessionId = "sandbox-concurrent-read-session";
		const readSession = createNodeFileReadSession({ cwd, sessionId });
		onTestFinished(() => readSession.dispose());
		const started = deferred<void>();
		const approval = deferred<SandboxPermissionDecision>();
		const prompts: RecordedAuthorizationRequest[] = [];
		const read = requireTool(
			createRegistrations({
				cwd,
				platform: "linux",
				sessionId,
				readSession,
				prompts,
				decision: () => {
					started.resolve();
					return prompts.length === 1 ? approval.promise : Promise.resolve("deny");
				},
			}),
			"read",
		);
		const execute = (signal?: AbortSignal) => read.execute(createRequest(sessionId, { path }, signal));
		const first = execute();
		await started.promise;
		const queued = async (signal?: AbortSignal) => {
			const checked = deferred<void>();
			setSandboxSessionReadRootResolver(() => {
				checked.resolve();
				return [];
			});
			const result = execute(signal);
			// 空根检查后只有微任务，下一轮事件循环时请求已进入审批等待。
			await checked.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			return { result };
		};
		const controller = new AbortController();
		const second = await queued(controller.signal);
		const cancelled = second.result.catch((error: unknown) => error);
		controller.abort();
		const third = await queued();
		const results = Promise.all([first, third.result]);
		try {
			expect(await Promise.race([cancelled, Promise.resolve("pending")])).toMatchObject({ name: "AbortError" });
			expect(prompts).toHaveLength(1);
		} finally {
			approval.resolve("allow_session");
			await results;
		}
		const [initial, resumed] = await results;
		expect(resumed.content).toEqual(initial.content);
		expect(prompts).toHaveLength(1);
		clearSessionGrants(sessionId);
		await expect(execute()).rejects.toThrow("outside workspace root");
		expect(prompts).toHaveLength(2);
	});

	it("preserves supportsParallelToolCalls across sandbox wrappers and deduplicates concurrent session grants", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "tengen-sandbox-concurrent-workspace-"));
		const outsideRoot = await mkdtemp(join(tmpdir(), "tengen-sandbox-concurrent-outside-"));
		const outsidePath = join(outsideRoot, "shared.txt");
		await writeFile(outsidePath, "concurrent-content", "utf8");
		let promptCalls = 0;
		let releaseFirstPrompt!: () => void;
		const firstPromptStarted = new Promise<void>((resolve) => {
			const original = resolve;
			releaseFirstPrompt = original;
		});
		let promptEntered!: () => void;
		const promptIsActive = new Promise<void>((resolve) => {
			promptEntered = resolve;
		});
		try {
			const authorization: CodingAgentSandboxAuthorizationPort = {
				isAvailable: () => true,
				request: async () => {
					promptCalls += 1;
					promptEntered();
					await firstPromptStarted;
					return "allow_session";
				},
			};
			const readSession = createNodeFileReadSession({ cwd, sessionId: "sandbox-concurrent-read-session" });
			onTestFinished(() => readSession.dispose());
			const sandboxTools = createCodingAgentSandboxTools({
				cwd,
				authorization,
				getSessionId: () => "sandbox-concurrent-read-session",
				environment: {
					createToolSet: () =>
						createNodeSandboxCodingToolEnvironment({
							cwd,
							platform: "linux",
							readSession,
							commandOperations: {
								async exec(_command, _cwd, execOptions) {
									execOptions.onData(Buffer.from("ok"));
									return { exitCode: 0 };
								},
							},
							editPathPolicy: { getRejectionReason: () => undefined },
							writePathPolicy: { getRejectionReason: () => undefined },
						}),
				},
			});
			const registrations = sandboxTools?.registrations ?? [];
			const readTool = requireTool(registrations, "read");
			const bashTool = requireTool(registrations, "bash");
			const editTool = requireTool(registrations, "edit");
			const writeTool = requireTool(registrations, "write");

			expect(readTool.supportsParallelToolCalls).toBe(true);
			expect(bashTool.supportsParallelToolCalls).toBe(true);
			expect(editTool.supportsParallelToolCalls).toBe(false);
			expect(writeTool.supportsParallelToolCalls).toBe(false);

			const first = readTool.execute(createRequest("sandbox-concurrent-read-session", { path: outsidePath }));
			const second = readTool.execute(createRequest("sandbox-concurrent-read-session", { path: outsidePath }));
			await promptIsActive;
			releaseFirstPrompt();

			const [firstResult, secondResult] = await Promise.all([first, second]);
			expect(promptCalls).toBe(1);
			expect(firstResult.content).toEqual(secondResult.content);
		} finally {
			await rm(cwd, { recursive: true, force: true });
			await rm(outsideRoot, { recursive: true, force: true });
		}
	});
});

interface CreateRegistrationsOptions {
	readonly cwd: string;
	readonly platform: NodeSandboxPlatform;
	readonly decision: SandboxPermissionDecision | (() => Promise<SandboxPermissionDecision>);
	readonly sessionId?: string;
	readonly prompts?: RecordedAuthorizationRequest[];
	readonly commandOperations?: ForegroundCommandOperations;
	readonly configurationSource?: RuntimeConfigurationSnapshotSource;
	readonly readSession?: ReturnType<typeof createNodeFileReadSession>;
	readonly sessionReadOnlyRoots?: readonly string[];
}

function createRegistrations(options: CreateRegistrationsOptions): readonly CodingToolRegistration[] {
	const defaultOperations: ForegroundCommandOperations = {
		async exec(_command, _cwd, execOptions) {
			execOptions.onData(Buffer.from("ok"));
			return { exitCode: 0 };
		},
	};
	const authorization: CodingAgentSandboxAuthorizationPort = {
		isAvailable: () => true,
		request: async (sessionId, request, sensitive) => {
			options.prompts?.push({ ...request, sessionId, sensitive });
			return typeof options.decision === "function" ? options.decision() : options.decision;
		},
	};
	const sandboxTools = createCodingAgentSandboxTools({
		cwd: options.cwd,
		authorization,
		getSessionId: () => options.sessionId,
		environment: {
			createToolSet: () =>
				createNodeSandboxCodingToolEnvironment({
					cwd: options.cwd,
					platform: options.platform,
					commandOperations: options.commandOperations ?? defaultOperations,
					configurationSource: options.configurationSource,
					readSession: options.readSession,
					editPathPolicy: { getRejectionReason: () => undefined },
					writePathPolicy: { getRejectionReason: () => undefined },
					sessionReadOnlyRoots: options.sessionReadOnlyRoots,
				}),
		},
	});
	if (!sandboxTools) throw new Error("Sandbox tool set is unavailable");
	return sandboxTools.registrations;
}

describe("sandbox guard for read-only tools (tengen-agent/tengen#112)", () => {
	let home: string;
	let cwd: string;

	beforeEach(async () => {
		home = await realpath(await mkdtemp(join(tmpdir(), "tengen-sandbox-home-")));
		cwd = join(home, "project");
		await mkdir(join(home, ".ssh"), { recursive: true });
		await writeFile(join(home, ".ssh", "known_hosts"), "secret", "utf8");
		await mkdir(join(cwd, "src"), { recursive: true });
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	});

	it.each([
		{ toolName: "ls", input: { path: "~/.ssh" } },
		{ toolName: "glob", input: { path: "~/.ssh", pattern: "*" } },
		{ toolName: "glob", input: { pattern: "/HOME/.ssh/*" } },
		{ toolName: "grep", input: { path: "~/.ssh/known_hosts", pattern: "zzzz" } },
		{ toolName: "find", input: { path: "~/.ssh", pattern: "*" } },
		{ toolName: "tree", input: { path: "~/.ssh" } },
	])("rejects $toolName on a deny path without prompting ($input)", async ({ toolName, input }) => {
		const fake = guardFakeTool(toolName, cwd, "allow_once");
		const resolvedInput = Object.fromEntries(
			Object.entries(input).map(([key, value]) => [key, value.replace("/HOME", home)]),
		);

		await expect(fake.tool.execute(createRequest("sandbox-read-session", resolvedInput))).rejects.toThrow(
			"Access denied by sandbox",
		);
		expect(fake.executions).toBe(0);
		expect(fake.prompts).toEqual([]);
	});

	it.each([
		{ toolName: "grep", input: { path: "~", pattern: "BEGIN" } },
		{ toolName: "glob", input: { pattern: "/HOME/.s*/known_hosts" } },
	])("rejects a recursive $toolName whose search root contains a deny path", async ({ toolName, input }) => {
		const fake = guardFakeTool(toolName, cwd, "allow_once");
		const resolvedInput = Object.fromEntries(
			Object.entries(input).map(([key, value]) => [key, value.replace("/HOME", home)]),
		);

		await expect(fake.tool.execute(createRequest("sandbox-read-session", resolvedInput))).rejects.toThrow(
			"Search a narrower directory",
		);
		expect(fake.executions).toBe(0);
	});

	it("runs read-only tools inside the workspace without prompting", async () => {
		for (const toolName of ["ls", "glob", "grep", "find", "tree"]) {
			const fake = guardFakeTool(toolName, cwd, "deny");
			await fake.tool.execute(createRequest("sandbox-read-session", { path: "src", pattern: "*" }));
			await fake.tool.execute(createRequest("sandbox-read-session", { pattern: "*" }));
			expect({ toolName, executions: fake.executions, prompts: fake.prompts }).toEqual({
				toolName,
				executions: 2,
				prompts: [],
			});
		}
	});

	it("asks for file.read before a read-only tool leaves the workspace", async () => {
		const outside = await mkdtemp(join(tmpdir(), "tengen-sandbox-ls-outside-"));
		try {
			const fake = guardFakeTool("ls", cwd, "deny");

			await expect(fake.tool.execute(createRequest("sandbox-read-session", { path: outside }))).rejects.toThrow(
				"outside workspace root",
			);
			expect(fake.executions).toBe(0);
			expect(fake.prompts).toEqual([expect.objectContaining({ toolName: "ls", capability: "file.read" })]);
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});
});

describe("session artifact directories (tool results, background task logs)", () => {
	let home: string;
	let cwd: string;
	let sessionLogs: string;
	let otherSessionLogs: string;

	beforeEach(async () => {
		home = await realpath(await mkdtemp(join(tmpdir(), "tengen-sandbox-artifacts-")));
		cwd = join(home, "project");
		const agentDir = join(home, ".tengen", "agent");
		sessionLogs = join(agentDir, "background-tasks", "session-a");
		otherSessionLogs = join(agentDir, "background-tasks", "session-b");
		await mkdir(cwd, { recursive: true });
		await mkdir(sessionLogs, { recursive: true });
		await mkdir(otherSessionLogs, { recursive: true });
		await writeFile(join(sessionLogs, "b1.log"), "dev server ready", "utf8");
		await writeFile(join(otherSessionLogs, "b1.log"), "other session", "utf8");
		await writeFile(join(agentDir, "auth.json"), "secret", "utf8");
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	});

	function registrationsFor(prompts: RecordedAuthorizationRequest[]) {
		return createRegistrations({
			cwd,
			platform: "win32",
			decision: "allow_once",
			sessionId: "sandbox-read-session",
			prompts,
			sessionReadOnlyRoots: [sessionLogs],
		});
	}

	it("reads the current session's task log inside the denied Tengen directory without asking", async () => {
		const prompts: RecordedAuthorizationRequest[] = [];
		const result = await requireTool(registrationsFor(prompts), "read").execute(
			createRequest("sandbox-read-session", { path: join(sessionLogs, "b1.log") }),
		);

		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("dev server ready") });
		expect(prompts).toEqual([]);
	});

	it("lets search tools look inside the current session's artifact directory", async () => {
		const fake = guardFakeTool("grep", cwd, "deny", [sessionLogs]);
		await fake.tool.execute(createRequest("sandbox-read-session", { path: sessionLogs, pattern: "ready" }));
		expect(fake.executions).toBe(1);
		expect(fake.prompts).toEqual([]);
	});

	it.each([
		{ name: "another session's log", path: () => join(otherSessionLogs, "b1.log") },
		{ name: "credentials next to it", path: () => join(home, ".tengen", "agent", "auth.json") },
	])("still denies $name", async ({ path }) => {
		const prompts: RecordedAuthorizationRequest[] = [];
		await expect(
			requireTool(registrationsFor(prompts), "read").execute(
				createRequest("sandbox-read-session", { path: path() }),
			),
		).rejects.toThrow("Access denied by sandbox");
		expect(prompts).toEqual([]);
	});

	it("does not allow writing into the current session's artifact directory", async () => {
		const prompts: RecordedAuthorizationRequest[] = [];
		await expect(
			requireTool(registrationsFor(prompts), "write").execute(
				createRequest("sandbox-read-session", { path: join(sessionLogs, "b1.log"), content: "tampered" }),
			),
		).rejects.toThrow("Access denied by sandbox");
	});

	it("does not follow a symlink in the artifact directory to credentials", async () => {
		await symlink(join(home, ".tengen", "agent", "auth.json"), join(sessionLogs, "escape.log"));
		const prompts: RecordedAuthorizationRequest[] = [];
		await expect(
			requireTool(registrationsFor(prompts), "read").execute(
				createRequest("sandbox-read-session", { path: join(sessionLogs, "escape.log") }),
			),
		).rejects.toThrow("Access denied by sandbox");
	});
});

function guardFakeTool(
	toolName: string,
	cwd: string,
	decision: SandboxPermissionDecision,
	sessionReadOnlyRoots?: readonly string[],
): {
	readonly tool: RuntimeToolDefinition;
	readonly executions: number;
	readonly prompts: RecordedAuthorizationRequest[];
} {
	const prompts: RecordedAuthorizationRequest[] = [];
	let executions = 0;
	const sandboxTools = createCodingAgentSandboxTools({
		cwd,
		authorization: {
			isAvailable: () => true,
			request: async (sessionId, request, sensitive) => {
				prompts.push({ ...request, sessionId, sensitive });
				return decision;
			},
		},
		getSessionId: () => "sandbox-read-session",
		environment: {
			createToolSet: () =>
				createNodeSandboxCodingToolEnvironment({
					cwd,
					platform: "linux",
					commandOperations: { exec: async () => ({ exitCode: 0 }) },
					editPathPolicy: { getRejectionReason: () => undefined },
					writePathPolicy: { getRejectionReason: () => undefined },
					sessionReadOnlyRoots,
				}),
		},
	});
	if (!sandboxTools) throw new Error("Sandbox tool set is unavailable");
	const tool = sandboxTools.guardReadOnlyTool<Readonly<Record<string, unknown>>>({
		name: toolName,
		label: toolName,
		description: toolName,
		inputSchema: { type: "object" },
		execute: async () => {
			executions += 1;
			return { content: [{ type: "text", text: "ran" }] };
		},
	});
	return {
		tool,
		get executions() {
			return executions;
		},
		prompts,
	};
}

interface RecordedAuthorizationRequest extends SandboxPermissionRequest {
	readonly sessionId: string;
	readonly sensitive: boolean;
}

function requireTool(registrations: readonly CodingToolRegistration[], toolName: string): RuntimeToolDefinition {
	const registration = registrations.find(({ tool }) => tool.name === toolName);
	if (!registration) throw new Error(`Missing sandbox tool registration: ${toolName}`);
	return registration.tool;
}

function createRequest(
	sessionId: string,
	input: Readonly<Record<string, unknown>>,
	signal: AbortSignal = new AbortController().signal,
): Parameters<RuntimeToolDefinition["execute"]>[0] {
	return {
		sessionId,
		turnId: "turn-1",
		toolCallId: "tool-call-1",
		input,
		signal,
	};
}
