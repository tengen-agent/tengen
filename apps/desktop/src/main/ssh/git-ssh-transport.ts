import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { SshPromptAnswer } from "./askpass-server.js";

const FRAME_LIMIT = 96 * 1024;
const READY_TIMEOUT = 5_000;

function terminateSshProcess(child: ChildProcess, env: NodeJS.ProcessEnv): void {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform !== "win32") {
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			child.kill();
		}
		return;
	}
	const root = env.SystemRoot ?? env.SYSTEMROOT;
	if (!root) {
		child.kill();
		return;
	}
	execFile(
		join(root, "System32", "taskkill.exe"),
		["/pid", String(child.pid), "/T", "/F"],
		{
			windowsHide: true,
			timeout: READY_TIMEOUT,
		},
		(error) => {
			if (error && child.exitCode === null && child.signalCode === null) child.kill();
		},
	);
}

export interface GitSshChallenge {
	readonly target: string;
	readonly round: string;
	readonly prompt: string;
	readonly hint?: string;
	readonly signal: AbortSignal;
}

interface GitSshTransportOptions {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly ssh: string;
	readonly sshUsesMsysFork?: boolean;
	readonly launcher: string;
	readonly entry: string;
	readonly node: string;
	readonly prompt: (challenge: GitSshChallenge) => Promise<SshPromptAnswer>;
}

function send(socket: Socket, message: Record<string, unknown>): boolean {
	return socket.write(`${JSON.stringify(message)}\n`);
}

function readFrames(socket: Socket, onFrame: (frame: Record<string, unknown>) => void): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (data: string) => {
		buffer += data;
		let end = buffer.indexOf("\n");
		while (end >= 0 && end <= FRAME_LIMIT && !socket.destroyed) {
			let value: unknown;
			try {
				value = JSON.parse(buffer.slice(0, end));
			} catch {
				socket.destroy();
				return;
			}
			buffer = buffer.slice(end + 1);
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				socket.destroy();
				return;
			}
			onFrame(value as Record<string, unknown>);
			end = buffer.indexOf("\n");
		}
		if (buffer.length > FRAME_LIMIT) socket.destroy();
	});
}

/** Only accept the argv Git produces for the OpenSSH variant, never arbitrary OpenSSH options. */
function parseSshArgs(value: unknown): { target: string; args: string[] } | undefined {
	if (!Array.isArray(value) || !value.every((arg): arg is string => typeof arg === "string")) return;
	const args: string[] = [];
	let i = 0;
	while (i < value.length) {
		if (value[i] === "--") {
			i++;
			break;
		}
		if (value[i] === "-o" && value[i + 1] === "SendEnv=GIT_PROTOCOL") args.push("-o", "SendEnv=GIT_PROTOCOL");
		else if (value[i] === "-p" && /^\d{1,5}$/.test(value[i + 1] ?? "")) args.push("-p", value[i + 1]);
		else break;
		i += 2;
	}
	const [target, command, ...rest] = value.slice(i);
	// The target is used in ssh_config substitutions (including ProxyCommand), not just as argv.
	if (!target || target.startsWith("-") || !/^[a-zA-Z0-9_@.:[\]+-]+$/.test(target)) return;
	if (typeof command !== "string" || command.includes("\0") || rest.length !== 0) return;
	return { target, args: [...args, "--", target, command] };
}

export async function createGitSshTransport(options: GitSshTransportOptions): Promise<{
	env: NodeJS.ProcessEnv;
	close(): void;
}> {
	// A short private directory keeps the socket name under macOS' sun_path limit.
	const directory = process.platform === "win32" ? undefined : await mkdtemp("/tmp/tengen-git-");
	const endpoint = directory
		? join(directory, "ssh.sock")
		: `\\\\.\\pipe\\tengen-git-${randomBytes(18).toString("hex")}`;
	const gitToken = randomBytes(32).toString("hex");
	const sockets = new Set<Socket>();
	const rounds = new Map<string, { target: string; signal: AbortSignal; pid: number | undefined }>();
	const launcherEnv = (token: string): NodeJS.ProcessEnv => ({
		TENGEN_GIT_SSH_ENDPOINT: endpoint,
		TENGEN_GIT_SSH_TOKEN: token,
		TENGEN_GIT_SSH_NODE: options.node,
		TENGEN_GIT_SSH_ENTRY: options.entry,
	});

	const server = createServer((socket) => {
		sockets.add(socket);
		socket.once("error", () => socket.destroy());
		socket.once("close", () => sockets.delete(socket));
		socket.setTimeout(READY_TIMEOUT, () => socket.destroy());
		let receive: ((frame: Record<string, unknown>) => void) | undefined;
		readFrames(socket, (frame) => {
			if (receive) return receive(frame);
			socket.setTimeout(0);
			if (frame.type === "ssh" && frame.token === gitToken) {
				const request = parseSshArgs(frame.args);
				if (!request) {
					send(socket, {
						type: "stderr",
						data: Buffer.from("Tengen: unsupported Git SSH arguments\n").toString("base64"),
					});
					socket.end(`${JSON.stringify({ type: "exit", code: 1 })}\n`);
					return;
				}
				const token = randomBytes(32).toString("hex");
				const authentication = new AbortController();
				const ssh = spawn(
					options.ssh,
					["-o", "PasswordAuthentication=no", "-o", "KbdInteractiveAuthentication=no", ...request.args],
					{
						cwd: options.cwd,
						env: {
							...options.env,
							...launcherEnv(token),
							TENGEN_GIT_SSH_MODE: "askpass",
							SSH_ASKPASS: options.launcher.replaceAll("\\", "/"),
							SSH_ASKPASS_REQUIRE: "force",
							DISPLAY: options.env.DISPLAY || ":0",
							...(frame.protocol === "version=2" ? { GIT_PROTOCOL: frame.protocol } : {}),
						},
						windowsHide: true,
						detached: process.platform !== "win32",
						stdio: "pipe",
					},
				);
				rounds.set(token, { target: request.target, signal: authentication.signal, pid: ssh.pid });
				const revoke = (): void => {
					rounds.delete(token);
					authentication.abort();
				};
				socket.once("close", () => {
					revoke();
					terminateSshProcess(ssh, options.env);
					ssh.stdin.destroy();
					ssh.stdout.destroy();
					ssh.stderr.destroy();
				});
				for (const [type, stream] of [
					["stdout", ssh.stdout],
					["stderr", ssh.stderr],
				] as const) {
					stream.on("data", (data: Buffer) => {
						if (!send(socket, { type, data: data.toString("base64") })) {
							stream.pause();
							socket.once("drain", () => stream.resume());
						}
					});
				}
				ssh.stdin.on("error", () => {
					/* Connection may close before Git finishes writing. */
				});
				ssh.once("error", (error) => {
					send(socket, {
						type: "stderr",
						data: Buffer.from(
							`Tengen: could not start OpenSSH (${(error as NodeJS.ErrnoException).code ?? "error"})\n`,
						).toString("base64"),
					});
				});
				ssh.once("close", (code) => {
					revoke();
					socket.end(`${JSON.stringify({ type: "exit", code: code ?? 1 })}\n`);
				});
				receive = (message) => {
					if (message.type === "end") ssh.stdin.end();
					else if (message.type === "stdin" && typeof message.data === "string" && !ssh.stdin.destroyed) {
						if (!ssh.stdin.write(Buffer.from(message.data, "base64"))) {
							socket.pause();
							ssh.stdin.once("drain", () => socket.resume());
						}
					}
				};
				return;
			}
			const round = typeof frame.token === "string" ? rounds.get(frame.token) : undefined;
			// ProxyJump can inherit the environment but must not answer for the primary child.
			// Git for Windows forks a same-image intermediary before executing askpass.
			const ownsPrompt =
				round?.pid && (frame.parent === round.pid || (options.sshUsesMsysFork && frame.forkParent === round.pid));
			if (
				frame.type !== "askpass" ||
				!round ||
				!ownsPrompt ||
				typeof frame.token !== "string" ||
				typeof frame.prompt !== "string"
			) {
				socket.destroy();
				return;
			}
			const request = new AbortController();
			const signal = AbortSignal.any([round.signal, request.signal]);
			socket.once("close", () => request.abort());
			receive = () => socket.destroy();
			const reply = (answer: SshPromptAnswer): void => {
				if (!signal.aborted) socket.end(`${JSON.stringify({ type: "answer", ...answer })}\n`);
			};
			void options
				.prompt({
					target: round.target,
					round: frame.token,
					prompt: frame.prompt,
					hint: typeof frame.hint === "string" ? frame.hint : undefined,
					signal,
				})
				.then(reply, () => reply({ ok: false }));
		});
	});
	const close = (): void => {
		for (const socket of sockets) socket.destroy();
		server.close(() => {
			if (directory) void rm(directory, { recursive: true, force: true }).catch(() => undefined);
		});
	};
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(endpoint, () => {
				server.removeListener("error", reject);
				server.on("error", close);
				resolve();
			});
		});
	} catch (error) {
		close();
		throw error;
	}
	return { env: { ...launcherEnv(gitToken), GIT_SSH: options.launcher, GIT_SSH_VARIANT: "ssh" }, close };
}
