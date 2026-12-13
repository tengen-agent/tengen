import {
	type CodemodeError,
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeTool,
	loadQuickJSWasm,
} from "@earendil-works/pi-codemode";
import { DISCOVERY_GLOBALS, type DiscoveryCatalog, discover } from "@earendil-works/pi-codemode/discovery";
import { type Static, Type } from "@sinclair/typebox";
import { type ImageContent, type TextContent, validateToolArguments } from "@tengen/ai";
import type {
	RuntimeToolDefinition,
	RuntimeToolExecutionRequest,
	RuntimeToolResult,
	ToolPolicy,
} from "@tengen/runtime-core/kernel";
import { estimateTokens } from "../../compaction/token-policy.js";
import { CODING_AGENT_MODEL_TOOL_ORDER } from "../../tool-policy/model-tool-order.js";
import { renderCodemodeResult } from "./codemode-result.js";
import {
	CODEMODE_TOOL_NAME,
	type CodemodeCallRecord,
	type CodemodeLevel,
	type CodemodeSandboxAssets,
	type CodemodeToolDetails,
} from "./contracts.js";
import { CODEMODE_WORKER_ADMISSION, type WorkerAdmission, type WorkerSlot } from "./worker-admission.js";

const CODEMODE_TIMEOUT_MS = 300_000;
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const SUMMARY_MAX_CHARS = 200;
const MAX_NESTED_CALLS = 128;
const READ_ONLY_TOOLS = new Set(["read", "grep", "glob", "dir_tree"]);
const INPUT_PREVIEW_MAX_CHARS = 300;

const codemodeSchema = Type.Object({
	description: Type.Optional(
		Type.String({
			description: "Brief user-facing reason for this tool call (max 100 chars).",
			maxLength: 100,
		}),
	),
	code: Type.String({
		description: "The raw body of an async JavaScript function. Not JSON, no code fence.",
		maxLength: 100_000,
	}),
});

export type CodemodeInput = Static<typeof codemodeSchema>;

export const CODEMODE_DESCRIPTION = `Run the body of an async JavaScript function in an isolated sandbox. Call only the listed read-only tools with await tools.<name>(args). Use await api("read") for a signature. Tool calls resolve to text (or content blocks for images) and reject on error. Check the available names before use.

Example: const a = await tools.read({path: "a.txt"}); return a.split("\\n").length;

Use text(), console.log(), image() or return to send back only the necessary results. No direct file access, commands, network, plugins, timers, require or import. Keep edits and other actions outside the script. Limit: ${MAX_NESTED_CALLS} tool calls.`;

export const CODEMODE_PREFER_GUIDANCE =
	"Prefer a script for batch file searches, reads and filtering large results. Return a concise conclusion.";

export type CodemodeOfferedLevel = Exclude<CodemodeLevel, "off">;

function renderCallableTools(names: readonly string[]): string {
	const listed = [...names].sort().map((name) => `tools.${name}`);
	return `Tools in scripts: ${listed.join(", ") || "none"}.`;
}

export function codemodeDescription(level: CodemodeOfferedLevel, callableNames: readonly string[] = []): string {
	const parts = [CODEMODE_DESCRIPTION, renderCallableTools(callableNames)];
	if (level === "prefer") parts.push(CODEMODE_PREFER_GUIDANCE);
	return parts.join("\n\n");
}

export interface CodemodeToolOptions {
	/** `auto` lists the tool with the neutral description; `prefer` adds guidance to script multi-step work. */
	readonly level: CodemodeOfferedLevel;
	/** The tools a script may call: already wrapped by the turn's interception pipeline. */
	readonly callable: ReadonlyMap<string, RuntimeToolDefinition>;
	readonly assets?: CodemodeSandboxAssets;
	readonly toolPolicy: ToolPolicy;
	readonly timeoutMs?: number;
	/** Defaults to the process-wide limit of two live workers. */
	readonly admission?: WorkerAdmission;
}

export function createCodemodeTool(options: CodemodeToolOptions): RuntimeToolDefinition<CodemodeInput> {
	const callable = new Map(
		[...options.callable].filter(([name, tool]) => name === tool.name && READ_ONLY_TOOLS.has(name)),
	);
	return {
		name: CODEMODE_TOOL_NAME,
		label: "Code Mode",
		description: codemodeDescription(options.level, [...callable.keys()]),
		inputSchema: codemodeSchema,
		modelOrder: CODING_AGENT_MODEL_TOOL_ORDER.codemode,
		execute: (request) => executeCodemode(request, { ...options, callable }),
	};
}

async function executeCodemode(
	request: RuntimeToolExecutionRequest<CodemodeInput>,
	options: CodemodeToolOptions,
): Promise<RuntimeToolResult> {
	const startedAt = Date.now();
	const calls: CodemodeCallRecord[] = [];
	let slot: WorkerSlot | undefined;
	let workerStarted = false;
	let sandbox: CodemodeSandbox | undefined;
	let result: CodemodeResult;
	try {
		slot = await (options.admission ?? CODEMODE_WORKER_ADMISSION).reserve(request.signal);
		const reserved = slot;
		const callable = [...options.callable.values()];
		sandbox = new CodemodeSandbox({
			tools: callable.map((tool) => createNestedTool(tool, request, calls, options.toolPolicy)),
			globals: createDiscoveryGlobals(createCatalog(callable)),
			timeoutMs: options.timeoutMs ?? CODEMODE_TIMEOUT_MS,
			memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			...(options.assets
				? { wasm: loadQuickJSWasm(options.assets.wasmPath), workerUrl: options.assets.workerUrl }
				: {}),
			acquireWorker: () => {
				workerStarted = true;
				return () => reserved.release();
			},
		});
		result = await sandbox.execute(request.input.code, { signal: request.signal });
	} catch (error) {
		result = { ok: false, error: toSandboxError(request.signal, error), output: [], calls: [] };
	} finally {
		if (!workerStarted) slot?.release();
		await sandbox?.close();
	}
	const rendered = renderCodemodeResult(result);
	const details: CodemodeToolDetails = {
		kind: "codemode",
		calls,
		durationMs: Date.now() - startedAt,
		tokens: {
			returned: estimateContentTokens(rendered.content),
			script: estimateContentTokens([{ type: "text", text: request.input.code }]),
		},
		...(result.ok ? {} : { error: { kind: result.error.kind, message: result.error.message } }),
	};
	return { content: rendered.content, details, isError: rendered.isError };
}

function toSandboxError(signal: AbortSignal, error: unknown): CodemodeError {
	if (signal.aborted) return { kind: "aborted", message: "The tool call was aborted." };
	return { kind: "sandbox", message: error instanceof Error ? error.message : String(error) };
}

/** One sandbox tool per callable tool; it validates and runs like a call the model made itself. */
function createNestedTool(
	tool: RuntimeToolDefinition,
	parent: RuntimeToolExecutionRequest<CodemodeInput>,
	calls: CodemodeCallRecord[],
	policy: ToolPolicy,
): CodemodeTool {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.inputSchema,
		async execute(args, { signal }) {
			signal.throwIfAborted();
			if (calls.length >= MAX_NESTED_CALLS) throw new Error("Codemode tool call limit reached");
			const index = calls.length;
			const startedAt = Date.now();
			const inputPreview = previewInput(args);
			const record = (
				status: CodemodeCallRecord["status"],
				text: string,
				content: readonly (TextContent | ImageContent)[] = [{ type: "text", text }],
			) => {
				calls[index] = {
					toolName: tool.name,
					inputPreview,
					status,
					durationMs: Date.now() - startedAt,
					summary: text.slice(0, SUMMARY_MAX_CHARS),
					resultTokens: estimateContentTokens(content),
				};
			};
			// Reserve the slot now so records stay in call order when calls overlap.
			calls.push({
				toolName: tool.name,
				inputPreview,
				status: "error",
				durationMs: 0,
				summary: "",
				resultTokens: 0,
			});
			parent.reportPhase?.(`Running ${tool.name}`);
			try {
				const input = validateNestedInput(tool, args);
				const allowed = await policy.authorize(
					{ sessionId: parent.sessionId, turnId: parent.turnId, toolName: tool.name, input },
					signal,
				);
				if (!allowed) throw new Error(`Tool execution denied by policy: ${tool.name}`);
				signal.throwIfAborted();
				const result = await tool.execute({
					sessionId: parent.sessionId,
					turnId: parent.turnId,
					toolCallId: `${parent.toolCallId}#${index + 1}`,
					input,
					messages: parent.messages,
					signal,
				});
				const text = joinText(result.content);
				if (result.isError) throw new Error(text);
				record("ok", text || "(image)", result.content);
				return result.content.some((block) => block.type === "image") ? result.content : text;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				record("error", message);
				throw error;
			}
		},
	};
}

function previewInput(args: unknown): string {
	const json = JSON.stringify(args ?? {}) ?? "";
	return json.length > INPUT_PREVIEW_MAX_CHARS ? `${json.slice(0, INPUT_PREVIEW_MAX_CHARS)}…` : json;
}

function validateNestedInput(tool: RuntimeToolDefinition, args: unknown): Readonly<Record<string, unknown>> {
	const input = args ?? {};
	if (typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`Tool "${tool.name}" takes an object as its argument.`);
	}
	if (tool.validateInput) return tool.validateInput(input as Record<string, unknown>);
	return validateToolArguments(
		{ name: tool.name, description: tool.description, parameters: Type.Unsafe({ ...tool.inputSchema }) },
		{ type: "toolCall", id: "codemode-validation", name: tool.name, arguments: input as Record<string, unknown> },
	);
}

function estimateContentTokens(content: readonly (TextContent | ImageContent)[]): number {
	return estimateTokens({
		role: "toolResult",
		toolName: CODEMODE_TOOL_NAME,
		toolCallId: "estimate",
		timestamp: 0,
		isError: false,
		content: [...content],
	});
}

function joinText(content: readonly (TextContent | ImageContent)[]): string {
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function createCatalog(tools: readonly RuntimeToolDefinition[]): DiscoveryCatalog {
	return {
		tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
		namespaces: [],
	};
}

function createDiscoveryGlobals(catalog: DiscoveryCatalog): CodemodeTool[] {
	return DISCOVERY_GLOBALS.map((name) => ({
		name,
		spread: true,
		execute: (args) => discover(catalog, name, args as unknown[]),
	}));
}
