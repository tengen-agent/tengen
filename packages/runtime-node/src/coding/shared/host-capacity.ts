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
export class HostCapacity {
	private active = 0;
	private readonly waiting = new Set<Waiter>();

	constructor(
		private readonly limits: Limits,
		private readonly busy: () => Error,
	) {}

	account() {
		const account = { active: 0, queued: 0 };
		const acquire = async (signal: AbortSignal) => {
			if (signal.aborted) throw new Error("Operation aborted");
			if (this.available(account)) {
				this.active++;
				account.active++;
			} else {
				if (this.waiting.size >= this.limits.queued || account.queued >= this.limits.queuedPerSession) {
					throw this.busy();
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
			return lease();
		};
		const lease = () => {
			let held = true;
			return () => {
				if (!held) return;
				held = false;
				this.active--;
				account.active--;
				for (const waiter of this.waiting) {
					if (!this.available(waiter.account)) continue;
					this.waiting.delete(waiter);
					waiter.admit();
					break;
				}
			};
		};
		return {
			acquire,
			// 重连只接管已经存在的资源，不可排队等自己的槽位，也不能忽略已占的容量。
			adopt: () => {
				this.active++;
				account.active++;
				return lease();
			},
		};
	}

	private available(account: Account) {
		return this.active < this.limits.active && account.active < this.limits.perSession;
	}
}
