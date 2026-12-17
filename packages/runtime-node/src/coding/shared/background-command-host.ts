import type { BackgroundCommandSnapshot } from "./background-command-service.js";
import type { NodeCommandSession } from "./command-session.js";

export interface BackgroundCommandProcess {
	stop(): void;
}

export interface DetachedProcessGroupListener {
	/** 终止超限等无法确认已退出的情况不触发 onExit。 */
	onError?(error: Error): void;
	onOutput(text: string): void;
	/** Every process of the group has exited (or the group was stopped). */
	onExit(): void;
}

/**
 * Processes a command left running in its process group after the command shell exited.
 *
 * The host keeps watching the group until it empties; `stop` terminates the whole group,
 * `release` only stops watching and leaves the processes running.
 */
export interface DetachedProcessGroup extends BackgroundCommandProcess {
	readonly processGroupId: number;
	/** Epoch ms at which the host confirmed the group outlived its shell. */
	readonly adoptedAt: number;
	/** Starts delivering output and exit; output produced before attaching is buffered. */
	attach(listener: DetachedProcessGroupListener): void;
	release(): void;
}

export interface SpawnBackgroundCommandProcessOptions {
	readonly command: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly onOutput: (text: string) => void;
	readonly onExit: (exitCode: number | undefined) => void;
	readonly onError: (error: Error) => void;
	/** Called right before `onExit` when processes of the command outlived the shell. */
	readonly onDetached?: (group: DetachedProcessGroup) => void;
}

export interface BackgroundCommandProcessOperations {
	spawn(options: SpawnBackgroundCommandProcessOptions): BackgroundCommandProcess;
	/**
	 * Resumes watching a group adopted by an earlier host process. Resolves `undefined` when the
	 * group is gone or its id now belongs to processes started after the adoption.
	 */
	reattach?(
		record: Pick<DetachedProcessRecord, "processGroupId" | "adoptedAt">,
	): Promise<DetachedProcessGroup | undefined>;
}

export interface BackgroundCommandOutput {
	readonly path: string;
	append(text: string): void;
	read(offset: number): string;
	/** Flushes and releases the file synchronously; later reads still work, appends are ignored. */
	close(): void;
}

export interface BackgroundCommandOutputStore {
	create(taskId: string): BackgroundCommandOutput;
	/** Reopens the output of a task from an earlier host process for reading. */
	open?(path: string): BackgroundCommandOutput;
}

/**
 * Durable record of one session's background tasks: their output logs and last known snapshots.
 *
 * Without it tasks live only in memory and their output in temporary files, so a host restart
 * forgets every task id the conversation still refers to. Foreground commands never reach it
 * unless they are promoted to background tasks.
 */
export interface BackgroundCommandTaskStore {
	/** 在启动时固定归属，续接后旧任务的输出和快照仍写回原会话。 */
	bindCurrent?(): BackgroundCommandTaskStore;
	/** Creates the durable output log of a task that starts in the background. */
	createOutput(taskId: string): BackgroundCommandOutput;
	/**
	 * Moves the temporary output of a foreground command that was just promoted into the store.
	 * The temporary output must not be written to afterwards; the returned output replaces it.
	 */
	adoptOutput(taskId: string, temporary: BackgroundCommandOutput): BackgroundCommandOutput;
	/** Reopens an existing log for appending (a process group reattached after a restart). */
	openOutput(path: string): BackgroundCommandOutput;
	/** Reads a recorded task's log from `offset` bytes. */
	readOutput(path: string, offset: number): string;
	/** Snapshots recorded by earlier host processes of the same session. */
	list(): readonly BackgroundCommandSnapshot[];
	save(snapshot: BackgroundCommandSnapshot): void;
}

/** What survives a host restart about one adopted process group. */
export interface DetachedProcessRecord {
	readonly processGroupId: number;
	readonly adoptedAt: number;
	readonly command: string;
	readonly cwd: string;
	readonly outputFile: string;
	readonly toolCallId?: string;
	/** Task id the group had; reused after a restart when the task store still knows it. */
	readonly taskId?: string;
}

/** Durable list of the adopted process groups that belong to one session. */
export interface DetachedProcessRegistry {
	bindCurrent?(): DetachedProcessRegistry;
	list(): readonly DetachedProcessRecord[];
	record(entry: DetachedProcessRecord): void;
	remove(processGroupId: number): void;
}

export interface BackgroundCommandHost {
	readonly commandSession?: NodeCommandSession;
	readonly processOperations: BackgroundCommandProcessOperations;
	/** Temporary outputs: every foreground command, and background tasks when there is no task store. */
	readonly outputStore: BackgroundCommandOutputStore;
	readonly taskStore?: BackgroundCommandTaskStore;
	readonly detachedProcessRegistry?: DetachedProcessRegistry;
}
