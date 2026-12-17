import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";

interface Limits {
	readonly active: number;
	readonly queued: number;
	readonly perSession: number;
	readonly queuedPerSession: number;
}

interface Account {
	active: number;
	queued: number;
}

interface Waiter {
	readonly account: Account;
	admit(): void;
}

/** 全局只持有资源计数和等待者，不存主体、授权或输入；两个限额一起取得，不嵌套等待。 */
export class ReadCapacity {
	private active = 0;
	private readonly waiting = new Set<Waiter>();

	constructor(private readonly limits: Limits) {}

	session() {
		const account = { active: 0, queued: 0 };
		return async <T>(signal: AbortSignal, execute: () => Promise<T>): Promise<T> => {
			if (signal.aborted) throw new Error("Operation aborted");
			if (this.available(account)) {
				this.active++;
				account.active++;
			} else {
				if (this.waiting.size >= this.limits.queued || account.queued >= this.limits.queuedPerSession) {
					throw new RuntimeToolExecutionError("File read capacity exhausted", {
						code: "read_busy",
						retryable: true,
					});
				}
				await new Promise<void>((resolve, reject) => {
					const cancel = () => {
						if (!this.waiting.delete(waiter)) return;
						account.queued--;
						reject(new Error("Operation aborted"));
					};
					const waiter = {
						account,
						admit: () => {
							signal.removeEventListener("abort", cancel);
							account.queued--;
							account.active++;
							this.active++;
							resolve();
						},
					};
					account.queued++;
					this.waiting.add(waiter);
					signal.addEventListener("abort", cancel, { once: true });
				});
			}
			try {
				if (signal.aborted) throw new Error("Operation aborted");
				return await execute();
			} finally {
				this.active--;
				account.active--;
				for (const waiter of this.waiting) {
					if (!this.available(waiter.account)) continue;
					this.waiting.delete(waiter);
					waiter.admit();
					break;
				}
			}
		};
	}

	private available(account: Account) {
		return this.active < this.limits.active && account.active < this.limits.perSession;
	}
}

export const fileReadCapacity = new ReadCapacity({ active: 16, queued: 128, perSession: 4, queuedPerSession: 16 });
