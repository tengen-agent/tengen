export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8;

export interface ToolCallWave<TCall> {
	readonly mode: "parallel" | "serial";
	readonly calls: readonly TCall[];
}

/**
 * 将同一次模型返回的工具调用按读写屏障语义切分为有序波次：
 * - 连续支持并行的调用合并为同一个 `parallel` 波次；
 * - 任何不支持并行的调用独立成为长度为 1 的 `serial` 屏障波次，严格隔离前后波次。
 */
export function partitionToolCallWaves<TCall>(
	calls: readonly TCall[],
	canRunInParallel: (call: TCall) => boolean,
): ToolCallWave<TCall>[] {
	const waves: { mode: "parallel" | "serial"; calls: TCall[] }[] = [];
	for (const call of calls) {
		if (canRunInParallel(call)) {
			const previous = waves[waves.length - 1];
			if (previous?.mode === "parallel") {
				previous.calls.push(call);
			} else {
				waves.push({ mode: "parallel", calls: [call] });
			}
			continue;
		}
		waves.push({ mode: "serial", calls: [call] });
	}
	return waves;
}

/**
 * 以有限并发执行单个波次并按输入顺序返回结果。
 * 当 `signal` 中止或某项抛出未捕获异常（如 AbortError）时，停止拉起剩余项，
 * 但等待已启动项收尾后再抛出错误，避免遗留未处理的 Promise 拒绝。
 */
export async function runWaveWithConcurrency<TCall, TResult>(
	calls: readonly TCall[],
	maxConcurrency: number,
	execute: (call: TCall) => Promise<TResult>,
	signal?: AbortSignal,
): Promise<TResult[]> {
	if (calls.length === 0) return [];
	const limit = Math.max(1, Math.min(maxConcurrency, calls.length));
	if (limit === 1) {
		const results: TResult[] = [];
		for (const call of calls) {
			signal?.throwIfAborted();
			results.push(await execute(call));
		}
		return results;
	}

	const results = new Array<TResult>(calls.length);
	let nextIndex = 0;
	let firstError: unknown;
	let hasError = false;

	const worker = async (): Promise<void> => {
		while (true) {
			if (hasError) return;
			if (signal?.aborted) {
				if (!hasError) {
					hasError = true;
					try {
						signal.throwIfAborted();
					} catch (error) {
						firstError = error;
					}
				}
				return;
			}
			const currentIndex = nextIndex;
			if (currentIndex >= calls.length) return;
			nextIndex += 1;
			try {
				results[currentIndex] = await execute(calls[currentIndex]);
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
				}
				return;
			}
		}
	};

	const workers = Array.from({ length: limit }, () => worker());
	await Promise.allSettled(workers);
	if (hasError) throw firstError;
	return results;
}
