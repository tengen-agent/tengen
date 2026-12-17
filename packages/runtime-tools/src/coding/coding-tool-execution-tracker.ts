import type { CapabilityBinding } from "@tengen/runtime-core/kernel";

export class CodingToolExecutionTracker {
	// 目录已把按值查到的 binding 还原为原对象。持有它的会话仍须看到硬撤销，
	// 最后一份引用消失后才回收；同名重注册使用新对象，不继承旧撤销。
	private readonly controllers = new WeakMap<CapabilityBinding, AbortController>();

	private controller(binding: CapabilityBinding) {
		let controller = this.controllers.get(binding);
		if (!controller) {
			controller = new AbortController();
			this.controllers.set(binding, controller);
		}
		return controller;
	}

	async run<TResult>(
		binding: CapabilityBinding,
		source: CapabilityBinding | undefined,
		parentSignal: AbortSignal,
		execute: (signal: AbortSignal) => Promise<TResult>,
		createRevokedError: () => Error,
	): Promise<TResult> {
		const local = this.controller(binding).signal;
		const original = source && this.controller(source).signal;
		const signal = AbortSignal.any(original ? [parentSignal, local, original] : [parentSignal, local]);
		try {
			signal.throwIfAborted();
			const result = await execute(signal);
			signal.throwIfAborted();
			return result;
		} catch (error) {
			if (local.aborted || original?.aborted) throw createRevokedError();
			throw error;
		}
	}

	signal(binding: CapabilityBinding): AbortSignal {
		return this.controller(binding).signal;
	}

	revoke(binding: CapabilityBinding, reason: string): void {
		this.controller(binding).abort(reason);
	}
}
