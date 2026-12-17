import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	createDurableIpc,
	createDurableLoopback,
	createDurablePeer,
	createOperationHost,
	type DurableApproval,
} from "@tengen/runtime-node/durable";
import { expect, onTestFinished } from "vitest";

import type { AgentPluginToolContribution } from "../../src/model-context/index.js";

/** 仅供隔离测试。原 handler 保留在宿主，Worker 只读取本次激活的声明。 */
export async function operationFixture(installed?: {
	tool: AgentPluginToolContribution;
	start(input: unknown, callId: string, cwd: string): Promise<void>;
	result(): Promise<string>;
}) {
	const directory = await mkdtemp(join(import.meta.dirname, ".operation-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	if (installed) await writeFile(join(directory, "contribution.json"), JSON.stringify(installed.tool));
	const effects: string[] = [];
	const issued: unknown[] = [];
	const queries: string[] = [];
	const approvals: string[] = [];
	let background: string | undefined;
	let running = true;
	const requests = () => readFile(join(directory, "requests"), "utf8");
	async function run(stage: string, reopen = false) {
		const path = reopen ? await readFile(join(directory, "path"), "utf8") : "";
		const identity = { subject: "sandbox-agent", family: "operation-family", epoch: reopen ? 2 : 1 };
		const operations = createOperationHost({
			async approve(key, _input, signal) {
				if (stage !== "parked") return true;
				// 只替代 UI 对话框。控制端拿到实际发来的审批，回复须经原协议和 Host 复核。
				const [client, remote] = createDurableLoopback();
				let pending: DurableApproval | undefined;
				const control = createDurablePeer({
					...identity,
					role: "control",
					peer: "host",
					transport: remote,
					handlers: {
						"approval.request": (item) => {
							pending = item;
							return { accepted: true };
						},
					},
				});
				const host = createDurablePeer({
					...identity,
					role: "host",
					peer: "control",
					transport: client,
					signal,
					validateApproval: (item) => item.revision === "r1" && item.digest === key.digest,
					handlers: {
						"approval.resolve": (item) => {
							if (item.allowed) approvals.push(item.operationId);
							return { accepted: true };
						},
					},
				});
				try {
					await host.connect();
					await host.request("approval.request", {
						...key,
						approvalId: "confirm",
						deadline: Date.now() + 10000,
						revision: "r1",
					});
					if (!pending || effects.length) return false;
					await control.request("approval.resolve", { ...pending, allowed: true });
					return approvals[0] === key.operationId;
				} finally {
					control.close();
					host.close();
				}
			},
			provision: !reopen,
			...identity,
			directory: join(directory, "receipts"),
			currentEpoch: () => identity.epoch,
			authorize: (key) => stage !== "revoked" && key.target === "resource-v1",
			async lookup(key) {
				if (key.operationId !== background) return { status: "unknown" };
				if (running) {
					running = false;
					return { status: "running" };
				}
				return { status: "succeeded", output: installed ? await installed.result() : "background receipt" };
			},
			async execute(key, input) {
				issued.push(input);
				if (stage === "parked" || (stage === "batch" && key.callId === "waiting")) {
					if (installed) await installed.start(input, key.callId, directory);
					background = key.operationId;
					effects.push(key.operationId);
					return { status: "running" };
				}
				effects.push(key.operationId);
				if (stage === "unknown") throw new Error("external outcome unavailable");
				return stage === "multiline" || stage === "projected" ? "x\n".repeat(2100) : JSON.stringify(input);
			},
		});
		const child = fork(join(import.meta.dirname, "operation-worker.ts"), [directory, stage, path], {
			silent: true,
			execArgv: ["--import", "tsx"],
			env: { SystemRoot: process.env.SystemRoot },
			timeout: 12000,
			killSignal: "SIGKILL",
		});
		const peer = createDurablePeer({
			...identity,
			role: "host",
			peer: "worker",
			transport: createDurableIpc(child),
			handlers: {
				"operation.start": ({ input, ...key }) => operations.start(key, input),
				"operation.get": async (key, context) => {
					queries.push(key.operationId);
					if (stage === "batch-unknown" && key.callId === "issued")
						return { operationId: key.operationId, status: "unknown" };
					const receipt = await operations.get(key, context.signal);
					return stage === "mismatch" ? { ...receipt, output: "unrelated result" } : receipt;
				},
				"operation.cancel": (key, context) => operations.cancel(key, context.signal),
			},
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (data) => {
			stdout += data;
		});
		child.stderr?.on("data", (data) => {
			stderr += data;
		});
		try {
			const [code] = await once(child, "close");
			expect([0, 2, 77], `${stderr} ${stdout}`).toContain(code);
			return { code, stdout, stderr };
		} finally {
			peer.close();
			operations.close();
		}
	}
	return {
		run,
		effects,
		queries,
		requests,
		issued,
		approvals,
		handlers: () => readFile(join(directory, "handlers"), "utf8"),
	};
}
