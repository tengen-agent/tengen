import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { encodeRemoteFrame, parseRemoteFrame } from "../src/protocol.ts";
import { KEEPALIVE_PING, KEEPALIVE_PONG } from "../src/websocket-transport.ts";
import type { RemoteHello, RemoteFrame, RemoteRole } from "../src/types.ts";

type ClientRole = Exclude<RemoteRole, "relay">;
type RelaySocket = WebSocket & { data: { pairingId: string; role: ClientRole; hello?: RemoteHello } };

interface RelayRoom {
	mobile?: RelaySocket;
	desktop?: RelaySocket;
}

const rooms = new Map<string, RelayRoom>();
const port = Number(process.env.TENGEN_FAKE_RELAY_PORT ?? 8787);

const sockets = new WebSocketServer({ noServer: true });
const server = createServer((request, response) => {
	if (request.url?.split("?")[0] === "/health") {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ ok: true, rooms: rooms.size }));
		return;
	}
	response.writeHead(request.url?.startsWith("/v2/relay/") ? 400 : 404).end();
});
server.on("upgrade", (request, stream, head) => {
	const match = /^\/v2\/relay\/([^/]+)\/(mobile|desktop)$/.exec(request.url?.split("?")[0] ?? "");
	if (!match) return stream.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	let pairingId: string;
	try {
		pairingId = decodeURIComponent(match[1]);
	} catch {
		return stream.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
	}
	const role: ClientRole = match[2] === "desktop" ? "desktop" : "mobile";
	sockets.handleUpgrade(request, stream, head, (ws) => {
		const socket: RelaySocket = Object.assign(ws, { data: { pairingId, role } });
		socket.on("error", () => socket.terminate());
		const room = rooms.get(socket.data.pairingId) ?? {};
		const current = room[socket.data.role];
		current?.close(1012, "replaced by a new connection");
		room[socket.data.role] = socket;
		rooms.set(socket.data.pairingId, room);
		socket.on("message", (raw, binary) => {
			const message = binary ? raw : raw.toString();
			if (typeof message !== "string") return closeInvalid(socket, "only text frames are supported");
			for (const line of message.split("\n").filter(Boolean)) {
				// The Cloudflare relay answers keepalives without waking the room; do the same.
				if (line === KEEPALIVE_PING) {
					socket.send(KEEPALIVE_PONG);
					continue;
				}
				let frame: RemoteFrame;
				try {
					frame = parseRemoteFrame(line);
				} catch {
					closeInvalid(socket, "invalid protocol frame");
					return;
				}
				if (frame.type === "hello") {
					socket.data.hello = frame;
					acknowledge(socket.data.pairingId);
					continue;
				}
				if (frame.type !== "sealed") return closeInvalid(socket, "only sealed frames cross the relay");
				const peer = peerFor(socket);
				if (!peer?.data.hello) {
					socket.send(encodeRemoteFrame({ type: "peer_status", online: false }));
					continue;
				}
				peer.send(encodeRemoteFrame(frame));
			}
		});
		socket.on("close", () => {
			const room = rooms.get(socket.data.pairingId);
			if (!room || room[socket.data.role] !== socket) return;
			delete room[socket.data.role];
			peerFor(socket)?.send(encodeRemoteFrame({ type: "peer_status", online: false }));
			if (!room.mobile && !room.desktop) rooms.delete(socket.data.pairingId);
		});
	});
});
server.listen(port, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("Missing relay port");
console.info(`[fake-relay] listening on http://127.0.0.1:${address.port}`);

function peerFor(socket: RelaySocket): RelaySocket | undefined {
	const room = rooms.get(socket.data.pairingId);
	return socket.data.role === "mobile" ? room?.desktop : room?.mobile;
}

function acknowledge(pairingId: string): void {
	const room = rooms.get(pairingId);
	const mobile = room?.mobile;
	const desktop = room?.desktop;
	if (!mobile?.data.hello || !desktop?.data.hello) return;
	mobile.send(
		encodeRemoteFrame({
			type: "hello_ack",
			protocolVersion: 2,
			connectionId: mobile.data.hello.connectionId,
			peerDeviceId: desktop.data.hello.deviceId,
			peerIdentityKey: desktop.data.hello.identityKey,
			peerEphemeralKey: desktop.data.hello.ephemeralKey,
		}),
	);
	desktop.send(
		encodeRemoteFrame({
			type: "hello_ack",
			protocolVersion: 2,
			connectionId: desktop.data.hello.connectionId,
			peerDeviceId: mobile.data.hello.deviceId,
			peerIdentityKey: mobile.data.hello.identityKey,
			peerEphemeralKey: mobile.data.hello.ephemeralKey,
		}),
	);
}

function closeInvalid(socket: RelaySocket, reason: string): void {
	socket.close(1003, reason);
}
