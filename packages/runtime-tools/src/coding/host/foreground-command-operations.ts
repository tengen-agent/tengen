export interface ForegroundCommandOperations {
	exec(
		command: string,
		cwd: string,
		options: {
			/** 宿主异步准备后，在创建子进程的同一同步段重新检查授权。 */
			readonly beforeSpawn?: () => void;
			readonly onData: (data: Uint8Array) => void;
			readonly signal?: AbortSignal;
			readonly timeout?: number;
			readonly env?: Readonly<Record<string, string | undefined>>;
		},
	): Promise<{ readonly exitCode: number | null }>;
}
