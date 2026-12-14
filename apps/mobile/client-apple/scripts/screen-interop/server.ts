/** Local, ephemeral v2 control/signaling fixture for the iPhone video test. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RemoteTransport, RemoteTransportHandlers } from "@tengen/remote-control";
import {
	buildPairingUri,
	encodeRemoteFrame,
	generateIdentityKeyPair,
	KEEPALIVE_PING,
	KEEPALIVE_PONG,
	parseRemoteFrame,
	RemoteConnection,
	RemoteEventJournal,
	randomToken,
	toBase64Url,
} from "@tengen/remote-control";
import { decodeRemoteDesktopSignal } from "@tengen/remote-desktop";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { build } from "vite";

type SocketData = { role: "lan" | "host" | "viewer"; handlers?: RemoteTransportHandlers };
type Socket = WebSocket & { data: SocketData };
const infoFile = process.argv[2];
if (!infoFile) throw new Error("Expected an output info file");
const identity = generateIdentityKeyPair();
const pairingId = randomToken(18);
const secret = randomToken(32);
const journal = new RemoteEventJournal();
let host: Socket | undefined;
let viewer: Socket | undefined;
let control: RemoteTransportHandlers | undefined;
const result = await build({
	configFile: false,
	build: {
		write: false,
		target: "esnext",
		lib: { entry: join(import.meta.dirname, "host.ts"), formats: ["es"] },
		rolldownOptions: { output: { codeSplitting: false } },
	},
});
const output = Array.isArray(result) ? result[0] : result;
if (!("output" in output)) throw new Error("Missing screen host output");
const hostScript = output.output.find((chunk) => chunk.type === "chunk" && chunk.isEntry)?.code;
if (!hostScript) throw new Error("Screen host bundle failed");

function connect(transport: RemoteTransport) {
	const connection = new RemoteConnection(transport, {
		role: "desktop",
		handshake: "accept",
		identity,
		deviceId: "screen-fixture",
		deviceName: "Screen Fixture",
		capabilities: { chat: true, sessionRead: true, screen: true },
		journal,
		onHello: () => ({ kind: "approve" }),
	});
	connection.onEvent((event) => {
		if (event.type === "state" && event.state === "online") {
			void connection.emitEvent("device.status", {
				deviceName: "Screen Fixture",
				lanEndpoints: [`127.0.0.1:${port}`],
				relayEnabled: true,
				relayBaseUrl: `ws://127.0.0.1:${port}`,
				screen: true,
				desktopControl: true,
				runningSessionCount: 0,
			});
		}
		if (event.type !== "remote-request") return;
		const request = event.request;
		let payload: unknown = {};
		if (request.method === "session.list") payload = { sessions: [] };
		if (request.method === "project.list") payload = { projects: [] };
		if (request.method === "model.list") payload = { models: [] };
		if (request.method === "screen.subscribe") {
			const body = request.payload;
			const active = !!body && typeof body === "object" && "active" in body && body.active === true;
			host?.send(JSON.stringify({ type: "screen", active }));
			payload = { screen: active ? "streaming" : "stopped", input: "ready" };
		}
		void connection.respond(request.requestId, { success: true, payload });
	});
	void connection.connect();
}

const server = createServer((request, response) => {
	const path = request.url?.split("?")[0];
	if (path === "/")
		return response
			.writeHead(200, { "content-type": "text/html" })
			.end('<script type="module" src="/host.js"></script>');
	if (path === "/host.js") return response.writeHead(200, { "content-type": "text/javascript" }).end(hostScript);
	if (path === "/config")
		return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pairingId }));
	response.writeHead(path === "/ready" ? (host ? 200 : 503) : 404).end();
});
const sockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, stream, head) => {
	const url = new URL(request.url ?? "/", "http://127.0.0.1");
	let role: SocketData["role"] | undefined;
	if (url.pathname === "/host") role = "host";
	if (url.pathname === `/v2/lan/${pairingId}`) role = "lan";
	if (url.pathname === `/v2/desktop/${pairingId}/viewer`) role = "viewer";
	if (!role) return stream.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	const protocols = request.headers["sec-websocket-protocol"]?.split(",").map((value) => value.trim()) ?? [];
	if (role !== "host" && !protocols.includes(`tengen.pairing.${secret}`))
		return stream.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
	const data: SocketData = { role };
	sockets.handleUpgrade(request, stream, head, (ws) => {
		const socket: Socket = Object.assign(ws, { data });
		socket.on("error", () => socket.terminate());
		if (socket.data.role === "host") host = socket;
		if (socket.data.role === "viewer") viewer = socket;
		if (host && viewer)
			host.send(JSON.stringify({ type: "signal", signal: { type: "peer_ready", protocolVersion: 1 } }));
		if (socket.data.role === "lan")
			connect({
				async connect(handlers) {
					socket.data.handlers = handlers;
				},
				async send(frame) {
					socket.send(encodeRemoteFrame(frame));
				},
				async close() {
					socket.close();
				},
			});
		socket.on("message", (raw, binary) => {
			const data = binary ? raw : raw.toString();
			if (typeof data !== "string") return;
			try {
				if (socket.data.role === "lan") {
					for (const line of data.split("\n").filter(Boolean)) {
						if (line === KEEPALIVE_PING) socket.send(KEEPALIVE_PONG);
						else socket.data.handlers?.onFrame(parseRemoteFrame(line));
					}
					return;
				}
				if (socket.data.role === "viewer") {
					for (const line of data.split("\n").filter(Boolean)) {
						host?.send(JSON.stringify({ type: "signal", signal: decodeRemoteDesktopSignal(JSON.parse(line)) }));
					}
					return;
				}
				const message: unknown = JSON.parse(data);
				if (!message || typeof message !== "object" || !("type" in message)) return;
				if (message.type === "signal" && "signal" in message)
					viewer?.send(`${JSON.stringify(decodeRemoteDesktopSignal(message.signal))}\n`);
				if (message.type === "control-open") {
					control?.onClose("replaced");
					connect({
						async connect(handlers) {
							control = handlers;
						},
						async send(frame) {
							host?.send(JSON.stringify({ type: "control", text: encodeRemoteFrame(frame) }));
						},
						async close() {
							control = undefined;
						},
					});
				}
				if (message.type === "control" && "text" in message && typeof message.text === "string")
					control?.onFrame(parseRemoteFrame(message.text.trim()));
				if (message.type === "control-close") control?.onClose("channel closed");
			} catch {
				// Never log the encrypted control payload, SDP or pairing credentials.
				console.error("Invalid screen fixture message");
				socket.close(1002);
			}
		});
		socket.on("close", () => {
			if (socket === viewer) viewer = undefined;
			if (socket === host) {
				host = undefined;
				control?.onClose("host closed");
			}
			socket.data.handlers?.onClose("closed");
		});
	});
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("Missing screen port");
const port = address.port;
writeFileSync(
	infoFile,
	JSON.stringify({
		port: port,
		invite: buildPairingUri({
			version: 2,
			pairingId,
			mobileSecret: secret,
			desktopIdentityKey: toBase64Url(identity.publicKey),
			desktopName: "Screen Fixture",
			lanEndpoints: [`127.0.0.1:${port}`],
			relayBaseUrl: `ws://127.0.0.1:${port}`,
		}),
	}),
);
