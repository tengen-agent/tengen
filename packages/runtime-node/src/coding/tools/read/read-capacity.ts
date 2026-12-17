import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import { HostCapacity } from "../../shared/host-capacity.js";

export class ReadCapacity extends HostCapacity {
	constructor(limits: ConstructorParameters<typeof HostCapacity>[0]) {
		super(
			limits,
			() =>
				new RuntimeToolExecutionError("File read capacity exhausted", {
					code: "read_busy",
					retryable: true,
				}),
		);
	}

	session() {
		const account = this.account();
		return async <T>(signal: AbortSignal, execute: () => Promise<T>): Promise<T> => {
			const release = await account.acquire(signal);
			try {
				if (signal.aborted) throw new Error("Operation aborted");
				return await execute();
			} finally {
				release();
			}
		};
	}
}

export const fileReadCapacity = new ReadCapacity({ active: 16, queued: 128, perSession: 4, queuedPerSession: 16 });
