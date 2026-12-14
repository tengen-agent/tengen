import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FakeRelay, generateIdentityKeyPair, RemoteConnection } from "../src/index.js";

const capabilities = { chat: true, sessionRead: true } as const;

function client(relay: FakeRelay, role: "mobile" | "desktop", deviceId: string) {
	return new RemoteConnection(relay.createTransport("pair-1", role), {
		role,
		deviceId,
		deviceName: deviceId,
		capabilities,
		identity: generateIdentityKeyPair(),
		connectionId: `${role}-connection`,
	});
}

describe("FakeRelay", () => {
	it("pairs mobile and desktop then forwards sealed requests and replayable events", async () => {
		const relay = new FakeRelay();
		const mobile = client(relay, "mobile", "phone-1");
		const desktop = client(relay, "desktop", "desktop-1");
		const events: string[] = [];
		desktop.onEvent((event) => {
			if (event.type !== "remote-request") return;
			void desktop.respond(event.request.requestId, { success: true, payload: { received: event.request.payload } });
		});
		mobile.onEvent((event) => {
			if (event.type === "remote-event") events.push(event.event.eventId);
		});

		await mobile.connect();
		await desktop.connect();
		for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mobile.getSnapshot().state).toBe("online");
		expect(desktop.getSnapshot().state).toBe("online");

		await expect(mobile.request("session.prompt", { text: "hello" }, "session-1")).resolves.toEqual({
			received: { text: "hello" },
		});
		const emitted = await desktop.emitEvent("session.message", { text: "private answer" }, "session-1");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(events).toEqual([emitted.eventId]);
		expect(desktop.getSnapshot().lastAckSequence).toBe(1);
	});

	it("refuses to forward anything that is not sealed after the handshake", async () => {
		const relay = new FakeRelay();
		const transport = relay.createTransport("pair-2", "mobile");
		await transport.connect({ onFrame: () => undefined, onClose: () => undefined });
		await expect(transport.send({ type: "ack", sequence: 1 })).rejects.toThrow(/plaintext/);
	});
});

it("模拟 Relay 在真实 WebSocket 上配对、转发密文、响应心跳并通知离线", async () => {
	const child = spawn(process.execPath, ["--import", "tsx", "scripts/fake-relay-server.ts"], {
		env: { ...process.env, TENGEN_FAKE_RELAY_PORT: "0" },
		stdio: ["ignore", "pipe", "inherit"],
	});
	const lines = createInterface({ input: child.stdout });
	const clients: WebSocket[] = [];
	try {
		const [line] = await once(lines, "line");
		const base = String(line).split(" ").at(-1) ?? "";
		expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, rooms: 0 });
		const connect = async (role: string) => {
			const socket = new WebSocket(`${base.replace("http:", "ws:")}/v2/relay/room/${role}`);
			clients.push(socket);
			await once(socket, "open");
			socket.send(
				JSON.stringify({
					type: "hello",
					protocolVersion: 2,
					role,
					deviceId: role,
					deviceName: role,
					connectionId: role,
					identityKey: "A".repeat(43),
					ephemeralKey: "B".repeat(43),
					capabilities: { chat: true, sessionRead: true },
				}),
			);
			return socket;
		};
		const desktop = await connect("desktop");
		const ack = once(desktop, "message");
		const mobile = await connect("mobile");
		const mobileAck = once(mobile, "message");
		expect(JSON.parse(String((await ack)[0]))).toMatchObject({ type: "hello_ack", peerDeviceId: "mobile" });
		expect(JSON.parse(String((await mobileAck)[0]))).toMatchObject({ type: "hello_ack", peerDeviceId: "desktop" });
		const sealed = { type: "sealed", nonce: "A".repeat(32), ciphertext: "QUJD" };
		mobile.send(`ping\n${JSON.stringify(sealed)}\n`);
		const [pong, received] = await Promise.all([once(mobile, "message"), once(desktop, "message")]);
		expect(String(pong[0])).toBe("pong");
		expect(JSON.parse(String(received[0]))).toEqual(sealed);
		mobile.send("invalid");
		const [closed, status] = await Promise.all([once(mobile, "close"), once(desktop, "message")]);
		expect(closed[0]).toBe(1003);
		expect(JSON.parse(String(status[0]))).toEqual({ type: "peer_status", online: false });
	} finally {
		lines.close();
		for (const client of clients) client.terminate();
		if (child.exitCode === null && child.signalCode === null) {
			const exit = once(child, "exit");
			child.kill();
			await exit;
		}
	}
});
