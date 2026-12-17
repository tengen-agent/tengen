import { channel } from "node:diagnostics_channel";
import { bindIdentity, type OperationIdentity, snapshot, validId } from "./identity.js";
import { type OperationOutcome, type OperationResult, openReceipts, outcome } from "./receipts.js";

export { type OperationIdentity, operationDigest } from "./identity.js";
export type { OperationOutcome, OperationResult } from "./receipts.js";

type Action = "start" | "get" | "cancel";
type Bound = ReturnType<typeof bindIdentity>;

export interface OperationHostOptions {
	/** 由宿主固定的私有本机位置，所有连接和重启均复用。 */
	directory: string;
	/** 仅在可信装配首次创建新收据库时设为 true；重连不得根据路径是否存在来推断。 */
	provision?: boolean;
	family: string;
	subject: string;
	epoch: number | string;
	currentEpoch(): number | string;
	/** 同步复核当前主体、能力、目标版本与参数上限。涉及异步审批时在 approve 返回后再次复核。 */
	authorize(identity: OperationIdentity, action: Action): boolean;
	approve?(identity: OperationIdentity, input: unknown, signal: AbortSignal): Promise<boolean>;
	/** 硬撤权会通知在途操作；普通断连只退休交互与回执，不代表物理操作已取消。 */
	signal?: AbortSignal;
	/** 仅允许受管能力。执行者在实际副作用前仍须校验资源与撤权，不得按名称回退到其他实现。 */
	execute(identity: OperationIdentity, input: unknown, signal: AbortSignal): Promise<OperationOutcome | string>;
	/** 仅在能按原身份查询、停止时提供。不得在查询路径补发启动。 */
	lookup?(identity: OperationIdentity, signal: AbortSignal): Promise<OperationOutcome>;
	cancelExternal?(identity: OperationIdentity): Promise<OperationOutcome>;
}

// 只保存活的物理控制句柄；跨连接共享，进程重启后不以句柄缺失推断未执行。
const handles = new Map<string, AbortController>();

const diagnostic = channel("tengen.runtime-node.operation");

// 只有审批与只读查询可以提前停止等待。执行与实际停止请求仍要等待物理回执。
async function untilRetired<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T | undefined> {
	if (signal.aborted) return undefined;
	let retire!: () => void;
	const retired = new Promise<undefined>((resolve) => {
		retire = () => resolve(undefined);
		signal.addEventListener("abort", retire, { once: true });
	});
	try {
		return await Promise.race([request(), retired]);
	} catch {
		// 审批端异常等价于未授权，不向调用方泄露原始诊断。
		return undefined;
	} finally {
		signal.removeEventListener("abort", retire);
	}
}

async function observe(
	identity: OperationIdentity,
	effect: () => Promise<OperationOutcome>,
	querySignal?: AbortSignal,
): Promise<OperationOutcome> {
	try {
		const result = await effect();
		// 受管端点由宿主绑定；若原回执还带有相关字段，必须与请求一致，不能改贴本次操作的标签。
		for (const [key, value] of Object.entries(identity)) {
			if (Object.hasOwn(result, key) && Reflect.get(result, key) !== value) return { status: "unknown" };
		}
		return outcome(result);
	} catch {
		// 悬挂查询退休后依然接住迟到拒绝，只发脱敏诊断，不再写库或交付给新连接。
		if (querySignal?.aborted) diagnostic.publish({ reason: "retired_lookup_failed" });
		// 包括超时和 AbortError：执行端抛错不能证明没有产生外部效果。
		return { status: "unknown" };
	}
}

export type OperationHost = ReturnType<typeof createOperationHost>;

/** 连接由可信宿主创建。操作身份与执行结果不包含本次连接的代次或请求 ID。 */
export function createOperationHost(options: OperationHostOptions) {
	const { family, subject, epoch, currentEpoch, authorize, signal, execute, lookup, cancelExternal } = options;
	const ask = options.approve;
	if (!validId(family) || !validId(subject) || (!validId(epoch) && !Number.isSafeInteger(epoch))) {
		throw new Error("invalid_operation_connection");
	}
	const store = openReceipts(options.directory, options.provision === true);
	const disconnected = new AbortController();
	const connection = signal ? AbortSignal.any([disconnected.signal, signal]) : disconnected.signal;
	let pending = 0;
	function check(identity: OperationIdentity, action: Action) {
		if (disconnected.signal.aborted || signal?.aborted) throw new Error("operation_revoked");
		try {
			if (currentEpoch() === epoch && authorize(identity, action) === true) return;
		} catch {
			// 权限源不可用时同样拒绝，不传递权限材料。
		}
		throw new Error("operation_revoked");
	}

	async function launch(bound: Bound, input: unknown, handle: string) {
		const controller = new AbortController();
		handles.set(handle, controller);
		const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
		try {
			if (ask) {
				const approval = AbortSignal.any([lifetime, disconnected.signal, AbortSignal.timeout(120_000)]);
				const allowed = await untilRetired(approval, () => ask(bound.identity, structuredClone(input), approval));
				if (allowed !== true || approval.aborted) {
					return store.settle(bound, { status: lifetime.aborted ? "cancelled" : "failed" });
				}
			}
			try {
				check(bound.identity, "start");
			} catch (error) {
				store.settle(bound, { status: "failed" });
				throw error;
			}
			// 最后一次读收据是派发准入点；等待审批时其他连接可能已取消或对账。
			if (lifetime.aborted || !store.canDispatch(bound)) return store.settle(bound, { status: "cancelled" });
			const result = await observe(bound.identity, async () => {
				const value = await execute(bound.identity, input, lifetime);
				return typeof value === "string" ? { status: "succeeded", output: value } : value;
			});
			// 先记录原操作事实，再判断旧连接是否仍可收到结果。取消意图不能覆盖已完成的效果。
			return store.settle(bound, result);
		} finally {
			handles.delete(handle);
		}
	}

	async function reconcile(bound: Bound, action: Action, handle: string, request?: AbortSignal) {
		if (action === "start") check(bound.identity, "get");
		const saved = store.read(bound);
		if (!saved) return { status: "not_found" } as const;
		if (saved.status !== "unknown" || request?.aborted) return saved;
		const local = handles.get(handle);
		const requested = action === "cancel" && store.requestCancel(bound, !!local || !!cancelExternal);
		if (local) {
			if (requested) local.abort();
			return { status: "running" } as const;
		}
		const stopping = requested && cancelExternal;
		if (stopping) {
			const result = await observe(bound.identity, () => stopping(bound.identity));
			check(bound.identity, action);
			return store.settle(bound, result);
		}
		if (!lookup) return saved;
		check(bound.identity, "get");
		// 只限制查询的等待与提交权；超时不等于原操作已停止，也不能覆盖实际停止请求的回执。
		const limit = new AbortController();
		const query = AbortSignal.any(request ? [connection, request, limit.signal] : [connection, limit.signal]);
		const timer = setTimeout(() => limit.abort(), 30_000);
		timer.unref();
		try {
			const result = await untilRetired(query, () =>
				observe(bound.identity, () => lookup(bound.identity, query), query),
			);
			check(bound.identity, action);
			check(bound.identity, "get");
			return result && !query.aborted ? store.settle(bound, result) : saved;
		} finally {
			clearTimeout(timer);
		}
	}

	async function invoke(
		action: Action,
		identity: OperationIdentity,
		input?: unknown,
		request?: AbortSignal,
	): Promise<OperationResult> {
		if (disconnected.signal.aborted) throw new Error("operation_revoked");
		const bound = bindIdentity(identity, family, subject);
		const handle = `${store.file}:${bound.key}`;
		pending++;
		try {
			check(bound.identity, action);
			const data = action === "start" ? snapshot(input, bound.identity.digest) : undefined;
			const started = action === "start" && store.admit(bound);
			const result = started ? await launch(bound, data, handle) : await reconcile(bound, action, handle, request);
			check(bound.identity, action);
			if (!started && "output" in result) check(bound.identity, "get");
			return { operationId: bound.identity.operationId, ...result };
		} finally {
			pending--;
			if (disconnected.signal.aborted && !pending) store.close();
		}
	}

	return {
		start: (identity: OperationIdentity, input: unknown) => invoke("start", identity, input),
		get: (identity: OperationIdentity, signal?: AbortSignal) => invoke("get", identity, undefined, signal),
		cancel: (identity: OperationIdentity, signal?: AbortSignal) => invoke("cancel", identity, undefined, signal),
		close() {
			if (disconnected.signal.aborted) return;
			disconnected.abort();
			if (!pending) store.close();
		},
	};
}
