import { channel } from "node:diagnostics_channel";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	RuntimeConfigurationCenter,
	RuntimeConfigurationSnapshotCoordinator,
} from "@tengen/runtime-core/configuration";
import { CODING_IMAGE_CONFIGURATION } from "@tengen/runtime-tools";
import { FOUNDATION_FILESYSTEM_CAPABILITIES } from "@tengen-agent/capability-sdk/foundation";
import { expect, it, onTestFinished } from "vitest";
import {
	createNodeFileReadSession,
	createNodeFileToolRegistrations,
	createNodeSandboxCodingToolEnvironment,
	createReadTool,
} from "../../../src/coding/index.js";

const allow = { getRejectionReason: () => undefined };
const denied = { details: { code: "read_permission_denied", retryable: false } };
async function fixture() {
	const root = await mkdtemp(join(import.meta.dirname, ".read-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "workspace");
	const external = join(root, "other");
	await mkdir(cwd);
	await mkdir(external);
	const path = join(cwd, "two words.txt");
	await writeFile(path, "one\ntwo\nthree");
	await writeFile(join(external, "two words.txt"), "outside");
	const sessionId = "private-session-id";
	const readSession = createNodeFileReadSession({ cwd, sessionId });
	onTestFinished(() => readSession.dispose());
	const center = new RuntimeConfigurationCenter();
	center.definitions.upsert({ source: { id: "test", revision: "1" }, definition: CODING_IMAGE_CONFIGURATION });
	onTestFinished(() => center.close());
	const options = {
		cwd,
		readSession,
		editPathPolicy: allow,
		writePathPolicy: allow,
		configurationSource: new RuntimeConfigurationSnapshotCoordinator(center),
	};
	const sandbox = createNodeSandboxCodingToolEnvironment({
		...options,
		platform: "linux",
		commandOperations: {
			async exec() {
				return { exitCode: 0 };
			},
		},
	});
	const full = createNodeFileToolRegistrations(options).find((r) => r.tool.name === "read");
	if (!sandbox || !full || !sandbox.hostServices.prepareRead) throw new Error("Missing session read binding");
	const source = new AbortController();
	const request = {
		sessionId,
		turnId: "t",
		toolCallId: "r",
		input: { path: "twowords.txt", offset: 2, limit: 1 },
		signal: source.signal,
	};
	const prepare = () => sandbox.hostServices.prepareRead!(request.input.path, cwd, sessionId, source.signal);
	const binding = sandbox.read.tool.bindForTurn?.({
		sessionId,
		reason: "turn",
		operationId: "t",
		signal: source.signal,
	});
	if (!binding) throw new Error("Missing configuration binding");
	onTestFinished(async () => {
		await binding.release();
	});
	const execute = () => binding.tool.execute(request);
	return { prepare, execute, sandbox, full: full.tool, request, source, readSession, path, external, cwd };
}

it("沙箱按纠正后的文件批准，重绑不丢门，裸调用、错会话、换参及许可重放都拒绝", async () => {
	const { prepare, execute, sandbox, request, path } = await fixture();
	await expect(execute()).rejects.toMatchObject(denied);
	await expect(sandbox.read.tool.execute(request)).rejects.toMatchObject(denied);
	const permitted = await prepare();
	expect(permitted.access).toMatchObject({ targetPath: path, allowed: true });
	const result = await permitted.run(execute);
	expect(result.content).toEqual([
		{ type: "text", text: "2:two\n\n[1 more lines in file. Use offset=3 to continue.]" },
	]);
	await expect(permitted.run(execute)).rejects.toMatchObject(denied);
	for (const change of [{ sessionId: "other" }, { input: { path: "../other/two words.txt" } }]) {
		const another = await prepare();
		await expect(another.run(() => sandbox.read.tool.execute({ ...request, ...change }))).rejects.toMatchObject(
			denied,
		);
	}
});

it.each(["redirect", "replace"])("首次审批前工作区被 %s 时不得将新目录视为已授权工作区", async (kind) => {
	const { cwd, external, prepare, path } = await fixture();
	await rename(cwd, `${cwd}.previous`);
	if (kind === "redirect") {
		await symlink(external, cwd, process.platform === "win32" ? "junction" : "dir");
	} else {
		await mkdir(cwd);
		await writeFile(path, "replacement");
	}
	await expect(prepare()).rejects.toMatchObject(denied);
});

it.each(["replace", "redirect", "grant"])("审批后 %s 时不得读取替换后的文件或沿用撤销的许可", async (kind) => {
	const { prepare, execute, cwd, external, path } = await fixture();
	const prepared = await prepare();
	if (kind === "replace") {
		await rename(path, join(cwd, "old.txt"));
		await writeFile(path, "replacement");
	} else if (kind === "redirect") {
		await rename(cwd, `${cwd}.previous`);
		await symlink(external, cwd, process.platform === "win32" ? "junction" : "dir");
	}
	await expect(prepared.run(execute, () => kind !== "grant")).rejects.toMatchObject(denied);
});

it("许可不能跨可信会话代次复用，外部参数不能主动切换绑定身份", async () => {
	const { cwd, request, path } = await fixture();
	let current = request.sessionId;
	const session = createNodeFileReadSession({ cwd, sessionId: current, readSessionId: () => current });
	onTestFinished(() => session.dispose());
	const prepared = await session.prepareRead(request.input.path, cwd, current, request.signal);
	const next = { ...request, sessionId: "new" };
	await expect(session.readLocal(path, next)).rejects.toMatchObject(denied);
	current = next.sessionId;
	await expect(prepared.run(() => session.readLocal(path, request))).rejects.toMatchObject(denied);
	await expect(session.readLocal(path, request)).rejects.toMatchObject(denied);
	expect((await session.readLocal(path, next)).toString()).toBe("one\ntwo\nthree");
});

it("审批复核异常不暴露原始诊断，审批期间取消不进入工具", async () => {
	const { source, prepare, execute } = await fixture();
	await expect(
		(await prepare()).run(execute, () => {
			throw new Error("private diagnostic");
		}),
	).rejects.toMatchObject(denied);
	const prepared = await prepare();
	source.abort();
	let called = false;
	await expect(
		prepared.run(async () => {
			called = true;
		}),
	).rejects.toThrow();
	expect(called).toBe(false);
});

it("同一宿主生命周期内服务饱和时取消排队读取，会话释放中断所有在途操作", async () => {
	const { prepare, execute, full, request, readSession } = await fixture();
	let release!: () => void;
	let entered!: () => void;
	const resume = new Promise<void>((resolve) => {
		release = resolve;
	});
	const active = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let started = 0;
	const prepared = await Promise.all(Array.from({ length: 4 }, () => prepare()));
	const pending = prepared.map((ticket) =>
		ticket.run(execute, async () => {
			if (++started === prepared.length) entered();
			await resume;
			return true;
		}),
	);
	try {
		await active;
		const aborted = new AbortController();
		const queued = full.execute({ ...request, signal: aborted.signal });
		aborted.abort();
		await expect(queued).rejects.toThrow("Operation aborted");
		const draining = Promise.allSettled([...pending, full.execute(request)]);
		readSession.dispose();
		expect((await draining).map((outcome) => outcome.status)).toEqual(Array(5).fill("rejected"));
	} finally {
		release();
	}
});

it("宿主读源失败时不回退到 operations 或本地同名文件", async () => {
	const { request, cwd } = await fixture();
	let direct = 0;
	const read = createReadTool(cwd, {
		readSource: async () => {
			throw new Error("provider denied");
		},
		operations: {
			async access() {
				direct++;
			},
			async readFile() {
				direct++;
				return Buffer.from("unexpected");
			},
		},
	});
	await expect(read.execute(request)).rejects.toThrow("provider denied");
	expect(direct).toBe(0);
});

it("受限本地例外根同时检查词法路径和规范路径，不允许借链接读取其他目录", async () => {
	const { request, cwd, path, external } = await fixture();
	const roots = [cwd];
	const readSession = createNodeFileReadSession({
		cwd: "ssh://test/project",
		sessionId: request.sessionId,
		localReadRoots: roots,
	});
	onTestFinished(() => readSession.dispose());
	roots.push(external);
	expect((await readSession.readLocal(path, request)).toString()).toBe("one\ntwo\nthree");
	await expect(readSession.readLocal(join(external, "two words.txt"), request)).rejects.toMatchObject(denied);
	const noRoots = createNodeFileReadSession({ cwd: "ssh://test/project", sessionId: request.sessionId });
	onTestFinished(() => noRoots.dispose());
	await expect(noRoots.readLocal(path, request)).rejects.toMatchObject(denied);
	await symlink(external, join(cwd, "outside"), process.platform === "win32" ? "junction" : "dir");
	await expect(readSession.readLocal(join(cwd, "outside", "two words.txt"), request)).rejects.toMatchObject(denied);
});

it("Full-access 绑定后保留文件错误、图片、行号和精确能力审计，撤销后零读取", async () => {
	const { full, request, readSession, cwd } = await fixture();
	const audit: unknown[] = [];
	const bus = channel("tengen.runtime-node.file-read");
	const collect = (message: unknown) => audit.push(message);
	bus.subscribe(collect);
	onTestFinished(() => {
		bus.unsubscribe(collect);
	});
	const binding = full.bindForTurn?.({
		sessionId: request.sessionId,
		reason: "turn",
		operationId: "t",
		signal: request.signal,
	});
	if (!binding) throw new Error("Missing bound read");
	onTestFinished(async () => {
		await binding.release();
	});
	const execute = (path: string) => binding.tool.execute({ ...request, input: { path } });
	expect((await execute("twowords.txt")).content).toEqual([{ type: "text", text: "1:one\n2:two\n3:three" }]);
	await expect(execute("missing")).rejects.toMatchObject({ details: { code: "read_file_not_found" } });
	await expect(execute(".")).rejects.toMatchObject({ details: { code: "read_is_a_directory" } });
	await writeFile(
		join(cwd, "example.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		),
	);
	expect((await execute("example.png")).content).toContainEqual(expect.objectContaining({ type: "image" }));
	readSession.dispose();
	await expect(execute("twowords.txt")).rejects.toMatchObject(denied);
	expect(audit).toContainEqual(
		expect.objectContaining({
			capabilityId: FOUNDATION_FILESYSTEM_CAPABILITIES.READ_BINARY_FILE.id,
			decision: "allow",
		}),
	);
	expect(audit).toContainEqual(expect.objectContaining({ decision: "deny" }));
	for (const value of [cwd, request.sessionId, "two words.txt", "example.png", "three"])
		expect(JSON.stringify(audit)).not.toContain(value);
});
