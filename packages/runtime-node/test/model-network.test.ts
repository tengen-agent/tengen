import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, expect, it } from "vitest";
import { createModelNetwork, type ModelNetwork } from "../src/host/model-network.js";

const servers: Server[] = [];
const networks: ModelNetwork[] = [];
async function listen(server: Server) {
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	return address.port;
}
function network(options: Parameters<typeof createModelNetwork>[0]) {
	const runtime = createModelNetwork(options);
	networks.push(runtime);
	return runtime;
}
async function tunnel(label: string) {
	const hits: string[] = [];
	const server = createServer();
	server.on("connect", (req, socket) => {
		hits.push(`${req.url}:${req.headers["proxy-authorization"] ?? ""}`);
		socket.on("error", () => socket.destroy());
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		socket.once("data", () =>
			socket.end(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${label.length}\r\n\r\n${label}`),
		);
	});
	const port = await listen(server);
	return { hits, proxy: { enabled: true, protocol: "http" as const, host: "127.0.0.1", port } };
}
afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
	await Promise.all(networks.splice(0).map((runtime) => runtime.dispose()));
});

it("并发实例分别经过指定代理；本地跳转到公网时按新 origin 重新路由", async () => {
	const first = await tunnel("first");
	const second = await tunnel("second");
	const a = network({ proxy: { ...first.proxy, username: "x", password: "y" } });
	const b = network({ env: { HTTP_PROXY: `http://127.0.0.1:${second.proxy.port}` } });
	const target = "http://model.invalid/v1/models";
	const port = await listen(createServer((_req, res) => res.writeHead(302, { location: target }).end()));
	const [one, two] = await Promise.all([a.fetchFor()(`http://127.0.0.1:${port}`), b.fetchFor()(target)]);
	expect(await one.text()).toBe("first");
	expect(await two.text()).toBe("second");
	expect(first.hits).toEqual(["model.invalid:80:Basic eDp5"]);
	expect(second.hits).toEqual(["model.invalid:80:"]);
});

it("无效代理不发送公网请求，排除项与环境 NO_PROXY 不进入代理", async () => {
	const { proxy, hits } = await tunnel("unexpected");
	let direct = 0;
	const port = await listen(
		createServer((_req, res) => {
			direct++;
			res.end("direct");
		}),
	);
	// IPv4 映射回环地址不在固定豁免集合里，可在不依赖 DNS 的情况下验证实际出口。
	const target = `http://[::ffff:7f00:1]:${port}`;
	const invalid = network({ proxy: { ...proxy, host: "" } });
	await expect(invalid.fetchFor()(target)).rejects.toThrow(/invalid/i);
	const excluded = network({ proxy, useProxy: () => false });
	expect(direct).toBe(0);
	const env = network({ env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: `[::ffff:7f00:1]:${port}` } });
	for (const fetch of [excluded.fetchFor("test"), env.fetchFor()]) {
		expect(await (await fetch(target)).text()).toBe("direct");
	}
	expect(hits).toEqual([]);
});

it("HTTPS 代理拒绝认证不直连，诊断不含请求和代理凭据", async () => {
	const server = createServer();
	const connections: string[] = [];
	server.on("connect", (req, socket) => {
		connections.push(req.url ?? "");
		socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
	});
	const port = await listen(server);
	const failures: unknown[] = [];
	const runtime = network({
		env: { HTTPS_PROXY: `http://user:password@127.0.0.1:${port}` },
		onFailure: (failure) => failures.push(failure),
	});
	await expect(runtime.fetchFor()("https://provider.invalid/secret?key=private")).rejects.toThrow();
	expect(connections).toEqual(["provider.invalid:443"]);
	expect(failures).toEqual([{ code: "PROXY_AUTH_ERROR", durationMs: expect.any(Number) }]);
});

it("局域网请求取消不报网络故障，连接失败保留诊断且不切换出口", async () => {
	const { hits, proxy } = await tunnel("unexpected");
	const failures: string[] = [];
	const fetch = network({ proxy, onFailure: ({ code }) => failures.push(code) }).fetchFor();
	const server = createServer((_req, res) => res.end("ok"));
	const port = await listen(server);
	const target = `http://127.0.0.1:${port}`;
	const controller = new AbortController();
	controller.abort(new DOMException("cancelled", "McpSetupLoginCancelled"));
	await expect(fetch(target, { signal: controller.signal })).rejects.toMatchObject({ name: "McpSetupLoginCancelled" });
	expect(failures).toEqual([]);
	expect(await (await fetch(target)).text()).toBe("ok");
	server.close();
	server.closeAllConnections();
	await once(server, "close");
	await expect(fetch(target)).rejects.toThrow();
	expect(failures).toEqual([expect.stringMatching(/^CONNECTION_(REFUSED|RESET)$/)]);
	expect(hits).toEqual([]);
});

it("旧池退役后流仍能读取，新请求被拒绝；取消不会重发", async () => {
	let end: () => void = () => {
		throw new Error("Stream not ready");
	};
	let requests = 0;
	const port = await listen(
		createServer((_req, res) => {
			requests++;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("data: hello\n\n");
			end = () => res.end("data: done\n\n");
		}),
	);
	const target = `http://127.0.0.1:${port}`;
	const runtime = network({ env: {} });
	const fetch = runtime.fetchFor();
	const response = await fetch(target);
	const closing = runtime.dispose();
	await expect(fetch(target)).rejects.toThrow(/retired/);
	end();
	expect(await response.text()).toContain("data: done");
	await closing;
	const controller = new AbortController();
	const stream = await network({ env: {} }).fetchFor()(target, { signal: controller.signal });
	controller.abort();
	await expect(stream.text()).rejects.toMatchObject({ name: "AbortError" });
	expect(requests).toBe(2);
});
