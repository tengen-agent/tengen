"use strict";

const { createConnection } = require("node:net");
const { createInterface } = require("node:readline");

const endpoint = process.env.TENGEN_GIT_SSH_ENDPOINT;
const token = process.env.TENGEN_GIT_SSH_TOKEN;
if (!endpoint || !token) process.exit(1);

const askpass = process.env.TENGEN_GIT_SSH_MODE === "askpass";
const socket = createConnection(endpoint);
const streams = { stdout: process.stdout, stderr: process.stderr };
const lines = createInterface({ input: socket, crlfDelay: Infinity });
let finished = false;

function finish(code) {
	if (finished) return;
	finished = true;
	process.stdin.pause();
	process.exitCode = code;
	lines.close();
	socket.destroy();
}

function send(message) {
	return socket.write(`${JSON.stringify(message)}\n`);
}

socket.once("connect", () => {
	if (askpass) {
		send({
			type: "askpass", token, prompt: process.argv[2], hint: process.env.SSH_ASKPASS_PROMPT,
			parent: Number(process.env.TENGEN_GIT_SSH_PARENT_PID), forkParent: Number(process.env.TENGEN_GIT_SSH_FORK_PARENT_PID),
		});
		return;
	}
	send({ type: "ssh", token, args: process.argv.slice(2), protocol: process.env.GIT_PROTOCOL });
	process.stdin.on("data", (data) => {
		if (!send({ type: "stdin", data: data.toString("base64") })) process.stdin.pause();
	});
	process.stdin.once("end", () => send({ type: "end" }));
	socket.on("drain", () => { if (!finished) process.stdin.resume(); });
});

lines.on("line", (line) => {
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		finish(1);
		return;
	}
	if (askpass && message.type === "answer") {
		if (message.ok && typeof message.value === "string") process.stdout.write(`${message.value}\n`);
		finish(message.ok ? 0 : 1);
		return;
	}
	if (!askpass && message.type === "exit" && Number.isInteger(message.code)) {
		finish(message.code);
		return;
	}
	if (!askpass && Object.hasOwn(streams, message.type) && typeof message.data === "string") {
		const stream = streams[message.type];
		if (!stream.write(Buffer.from(message.data, "base64"))) {
			socket.pause();
			stream.once("drain", () => socket.resume());
		}
		return;
	}
	finish(1);
});

socket.once("error", () => finish(1));
socket.once("close", () => finish(1));
