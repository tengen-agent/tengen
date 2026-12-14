// 脚手架把 SDK 和 Vite 工具写入新项目，它们不会出现在 CLI 自身的运行依赖里。
const scaffold = ["@tengen-agent/plugin-sdk", "@tengen-agent/plugin-vite"];

export function dependencyGraph(manifests) {
	const graph = new Map();
	for (const [name, manifest] of manifests) {
		const dependencies = new Set(name === "@tengen-agent/plugin-cli" ? scaffold : []);
		for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
			for (const dep of Object.keys(manifest[field] ?? {})) {
				if (dep.startsWith("@tengen-agent/")) dependencies.add(dep);
			}
		}
		graph.set(name, [...dependencies]);
	}
	const visited = new Set();
	const active = new Set();
	function visit(name) {
		if (!graph.has(name)) throw new Error(`未知的发布依赖：${name}`);
		if (active.has(name)) throw new Error(`循环发布依赖：${name}`);
		if (visited.has(name)) return;
		active.add(name);
		for (const dep of graph.get(name)) visit(dep);
		active.delete(name);
		visited.add(name);
	}
	for (const name of graph.keys()) visit(name);
	return graph;
}

function wait(ms, signal) {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", cancel);
			resolve();
		}, ms);
		function cancel() {
			clearTimeout(timer);
			reject(signal.reason);
		}
		signal.addEventListener("abort", cancel, { once: true });
	});
}

// 完整预检后才允许写。每个节点只有一个任务，唯有摘要和来源全部确认才会兑现其 Promise。
export async function scheduleRelease(items, graph, { check, upload, accepted = new Set(), report = () => {} }) {
	const controller = new AbortController();
	const { signal } = controller;
	const byName = new Map(items.map((item) => [item.name, item]));
	const jobs = new Map();
	const timer = setTimeout(
		() => controller.abort(new Error("整批发布超时：请核对正在处理的包，不要重复上传")),
		15 * 60_000,
	);
	const initial = new Map();
	async function release(item) {
		const state = initial.get(item.name);
		if (state === "verified") return;
		if (state === "pending" && !accepted.has(item.name)) {
			await Promise.all(
				graph
					.get(item.name)
					.filter((dep) => byName.has(dep))
					.map(start),
			);
			signal.throwIfAborted();
			// 上游可能处理数分钟，写入前重新确认此版本仍未被占用。
			const current = await check(item, signal);
			signal.throwIfAborted();
			if (current === "verified") return;
			if (current === "pending") {
				report(item, "uploading");
				await upload(item, signal);
			}
		}
		report(item, "processing");
		for (let seconds = 5; ; seconds = Math.min(seconds * 2, 60)) {
			signal.throwIfAborted();
			if ((await check(item, signal)) === "verified") return;
			await wait(seconds * 1000, signal);
		}
	}
	function start(name) {
		if (!jobs.has(name)) {
			const item = byName.get(name);
			const job = release(item).then(
				() => report(item, "verified"),
				(error) => {
					if (!signal.aborted) {
						report(item, "failed");
						controller.abort(error);
					}
					throw error;
				},
			);
			jobs.set(name, job);
		}
		return jobs.get(name);
	}
	try {
		await Promise.all(
			items.map(async (item) => {
				if (!graph.has(item.name)) throw new Error(`未声明的发布节点：${item.name}`);
				initial.set(item.name, await check(item, signal));
			}),
		);
		signal.throwIfAborted();
		await Promise.all(items.map((item) => start(item.name)));
	} catch (error) {
		controller.abort(error);
		// 已经开始的上传必须完成回执记录；不再放行新节点。
		await Promise.allSettled(jobs.values());
		throw signal.reason;
	} finally {
		clearTimeout(timer);
	}
}
