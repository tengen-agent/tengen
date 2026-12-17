import type {
	BackgroundCommandHost,
	BackgroundCommandOutput,
	BackgroundCommandProcess,
	BackgroundCommandTaskStore,
	DetachedProcessGroup,
	DetachedProcessRecord,
} from "./background-command-host.js";
import type {
	BackgroundCommandEvent,
	BackgroundCommandService,
	BackgroundCommandSnapshot,
	BackgroundCommandStatus,
	BackgroundCommandStopReason,
	ReadBackgroundCommandOutputOptions,
	SpawnBackgroundCommandOptions,
} from "./background-command-service.js";
import { sliceTerminalOutputTail } from "./text-decoding.js";

type TaskOwner = Pick<BackgroundCommandHost, "taskStore" | "detachedProcessRegistry"> & { readonly sessionId?: string };

interface BackgroundCommandTask {
	readonly owner: TaskOwner;
	release?: () => void;
	stopping?: boolean;
	snapshot: BackgroundCommandSnapshot;
	process: BackgroundCommandProcess;
	output: BackgroundCommandOutput;
	readOffset: number;
	writtenBytes: number;
	ended: boolean;
	notified: boolean;
	foreground: boolean;
	onForegroundUpdate?: SpawnBackgroundCommandOptions["onForegroundUpdate"];
	notifyOnExit: boolean;
	waiters: Array<() => void>;
	outputTimer?: ReturnType<typeof setTimeout>;
	stopReason?: BackgroundCommandStopReason;
	/** Present on `detached-process` tasks: dispose releases it instead of stopping it. */
	detachedGroup?: DetachedProcessGroup;
}

/**
 * A task that is no longer in the live list: cleared by the user, or recorded by an earlier host
 * process of the same session. It has no process; only its snapshot and output stay readable.
 */
interface ArchivedBackgroundCommandTask {
	readonly owner: TaskOwner;
	snapshot: BackgroundCommandSnapshot;
	readonly read: (offset: number) => string;
	readOffset: number;
}

const TAIL_MAX_CHARS = 2048;
const TASK_ID_PATTERN = /^b(\d+)$/;
const OUTPUT_EVENT_THROTTLE_MS = 200;

export function createBackgroundCommandService(host: BackgroundCommandHost): BackgroundCommandService {
	const tasks = new Map<string, BackgroundCommandTask>();
	// 只供按 id 读取（get / readOutput），不进 list()：侧边栏清除和宿主重启都不能让模型手里的任务 id 失效。
	const archived = new Map<string, ArchivedBackgroundCommandTask>();
	const taskStore = host.taskStore;
	const listeners: Array<(event: BackgroundCommandEvent) => void> = [];
	const notificationListeners: Array<(task: BackgroundCommandSnapshot) => void> = [];
	const registry = host.detachedProcessRegistry;
	let counter = 0;
	let disposed = false;
	let draining = 0;
	const current = () => host.commandSession?.current();
	const initialOwner: TaskOwner = { taskStore, detachedProcessRegistry: registry, sessionId: current() };
	const visible = (task: { owner: TaskOwner }) => task.owner.sessionId === current();
	const nextTaskId = (): string => `b${++counter}`;

	const persistSnapshot = (snapshot: BackgroundCommandSnapshot, { taskStore }: TaskOwner): void => {
		if (!taskStore) return;
		try {
			taskStore.save(snapshot);
		} catch (error) {
			console.warn(`Failed to record background task ${snapshot.id}.`, error);
		}
	};

	/** Output of a task that is visible as a background task from the start. */
	const createTaskOutput = (taskId: string, { taskStore }: TaskOwner): BackgroundCommandOutput => {
		if (taskStore) {
			try {
				return taskStore.createOutput(taskId);
			} catch (error) {
				console.warn(
					`Failed to create durable output for background task ${taskId}; using a temporary file.`,
					error,
				);
			}
		}
		return host.outputStore.create(taskId);
	};

	/** Reopens the log of a process group adopted by an earlier host process. */
	const reopenRecordedOutput = (path: string, taskId: string): BackgroundCommandOutput => {
		try {
			const reopened = taskStore ? taskStore.openOutput(path) : host.outputStore.open?.(path);
			if (reopened) return reopened;
		} catch (error) {
			console.warn(`Failed to reopen background task output ${path}.`, error);
		}
		return createTaskOutput(taskId, host);
	};

	/** A promoted foreground command becomes a background task: its temporary log moves into the store. */
	const moveOutputIntoTaskStore = (task: BackgroundCommandTask): void => {
		const { taskStore } = task.owner;
		if (!taskStore) return;
		const temporary = task.output;
		try {
			task.output = taskStore.adoptOutput(task.snapshot.id, temporary);
		} catch (error) {
			console.warn(`Failed to keep the output of background task ${task.snapshot.id}.`, error);
			try {
				task.output = host.outputStore.open?.(temporary.path) ?? temporary;
			} catch (reopenError) {
				console.warn(`Failed to reopen background task output ${temporary.path}.`, reopenError);
			}
		}
		task.snapshot = { ...task.snapshot, outputFile: task.output.path };
	};

	const archiveRecorded = (store: BackgroundCommandTaskStore, snapshot: BackgroundCommandSnapshot): void => {
		archived.set(snapshot.id, {
			owner: initialOwner,
			snapshot,
			read: (offset) => store.readOutput(snapshot.outputFile, offset),
			readOffset: 0,
		});
	};

	/** Ids of recorded process groups this host can try to reattach; others cannot still be running. */
	const reattachableTaskIds = (): ReadonlySet<string> => {
		if (!registry || !host.processOperations.reattach) return new Set();
		try {
			return new Set(registry.list().flatMap((record) => (record.taskId ? [record.taskId] : [])));
		} catch (error) {
			console.warn("Failed to read detached process groups.", error);
			return new Set();
		}
	};

	/**
	 * Loads the tasks an earlier host process recorded for this session into the archive and continues
	 * their id sequence, so ids the conversation already mentions keep pointing at the same task.
	 */
	const restoreRecordedTasks = (): void => {
		if (!taskStore) return;
		let recorded: readonly BackgroundCommandSnapshot[];
		try {
			recorded = taskStore.list();
		} catch (error) {
			console.warn("Failed to read recorded background tasks.", error);
			return;
		}
		const reattachable = reattachableTaskIds();
		for (const snapshot of recorded) {
			counter = Math.max(counter, taskNumber(snapshot.id));
			const restored =
				snapshot.status === "running" && !reattachable.has(snapshot.id)
					? endInterruptedSnapshot(snapshot)
					: snapshot;
			if (restored !== snapshot) persistSnapshot(restored, host);
			archiveRecorded(taskStore, restored);
		}
	};

	const notifyObservers = <T>(observers: Array<(value: T) => void>, value: T): void => {
		for (const observer of observers) {
			try {
				observer(value);
			} catch (error) {
				console.warn("Background command observer failed.", error);
			}
		}
	};

	const emit = (event: BackgroundCommandEvent): void => {
		notifyObservers(listeners, event);
	};

	const publishUpdate = (task: BackgroundCommandTask, type: "task_output" | "task_ended"): void => {
		if (!visible(task)) return;
		if (task.foreground) {
			if (task.onForegroundUpdate) notifyObservers([task.onForegroundUpdate], { ...task.snapshot });
			return;
		}
		emit({ type, task: { ...task.snapshot } });
	};

	const scheduleOutputEvent = (task: BackgroundCommandTask): void => {
		if (task.outputTimer || task.ended) return;
		task.outputTimer = setTimeout(() => {
			task.outputTimer = undefined;
			if (!task.ended) publishUpdate(task, "task_output");
		}, OUTPUT_EVENT_THROTTLE_MS);
	};

	const finish = (
		task: BackgroundCommandTask,
		status: BackgroundCommandStatus,
		exitCode: number | undefined,
	): void => {
		if (task.ended) return;
		task.ended = true;
		if (task.outputTimer) {
			clearTimeout(task.outputTimer);
			task.outputTimer = undefined;
		}
		task.output.close();
		if (task.detachedGroup && status !== "failed") forgetDetachedGroup(task.detachedGroup.processGroupId, task.owner);
		task.snapshot = {
			...task.snapshot,
			status: task.stopping && (status !== "failed" || exitCode !== undefined) ? "killed" : status,
			exitCode,
			endedAt: Date.now(),
			...(task.stopReason ? { endedBy: task.stopReason } : {}),
		};
		if (!task.foreground) persistSnapshot(task.snapshot, task.owner);

		task.release?.();
		task.release = undefined;
		const waiters = task.waiters.splice(0, task.waiters.length);
		for (const waiter of waiters) {
			try {
				waiter();
			} catch {
				// A waiter must not interrupt task finalization.
			}
		}

		publishUpdate(task, "task_ended");
		if (task.foreground) {
			// 前台记录由 wait 取走结果时释放，允许短命令先于 wait 退出。
			task.onForegroundUpdate = undefined;
			return;
		}
		if (visible(task) && task.notifyOnExit && !task.notified) {
			task.notified = true;
			notifyObservers(notificationListeners, { ...task.snapshot });
		}
	};

	const appendOutput = (task: BackgroundCommandTask, text: string): void => {
		if (!text || task.ended) return;
		task.output.append(text);
		task.writtenBytes += Buffer.byteLength(text, "utf-8");
		task.snapshot = {
			...task.snapshot,
			tail: sliceTerminalOutputTail(task.snapshot.tail + text, TAIL_MAX_CHARS),
		};
		scheduleOutputEvent(task);
	};

	const forgetDetachedGroup = (processGroupId: number, { detachedProcessRegistry: registry }: TaskOwner): void => {
		try {
			registry?.remove(processGroupId);
		} catch (error) {
			console.warn("Failed to forget detached process group.", error);
		}
	};

	/** Registers an adopted process group as a running `detached-process` task. */
	const trackDetachedGroup = (
		id: string,
		group: DetachedProcessGroup,
		source: Pick<DetachedProcessRecord, "command" | "cwd" | "toolCallId">,
		options: {
			readonly output: BackgroundCommandOutput;
			readonly notify: boolean;
			readonly owner: TaskOwner;
			readonly release?: () => void;
		},
	): BackgroundCommandTask => {
		const task: BackgroundCommandTask = {
			owner: options.owner,
			release: options.release,
			snapshot: {
				id,
				command: source.command,
				cwd: source.cwd,
				status: "running",
				outputFile: options.output.path,
				exitCode: undefined,
				startedAt: group.adoptedAt,
				toolCallId: source.toolCallId,
				tail: "",
				kind: "detached-process",
				processGroupId: group.processGroupId,
			},
			process: group,
			output: options.output,
			readOffset: 0,
			writtenBytes: 0,
			ended: false,
			notified: false,
			// 重启后接管的进程仍可管理，但不向新会话发送旧命令的完成通知。
			foreground: false,
			notifyOnExit: options.notify,
			waiters: [],
			detachedGroup: group,
		};
		tasks.set(id, task);
		persistSnapshot(task.snapshot, task.owner);
		if (visible(task)) emit({ type: "task_started", task: { ...task.snapshot } });
		group.attach({
			onOutput: (text) => appendOutput(task, text),
			onExit: () => finish(task, "completed", undefined),
			onError(error) {
				appendOutput(task, `\nCould not verify process group termination: ${error.message}\n`);
				finish(task, "failed", undefined);
			},
		});
		return task;
	};

	const adoptDetachedGroup = (origin: BackgroundCommandTask, group: DetachedProcessGroup): void => {
		const id = nextTaskId();
		const output = createTaskOutput(id, origin.owner);
		const release = origin.release;
		origin.release = undefined;
		const adopted = trackDetachedGroup(id, group, origin.snapshot, {
			output,
			notify: true,
			owner: origin.owner,
			release,
		});
		if (disposed || draining || origin.stopping) {
			stop(id, origin.stopReason ?? "dispose");
		}
		origin.snapshot = { ...origin.snapshot, detachedTaskId: adopted.snapshot.id };
		if (!origin.foreground) persistSnapshot(origin.snapshot, origin.owner);
		if (adopted.ended) return;
		try {
			origin.owner.detachedProcessRegistry?.record({
				processGroupId: group.processGroupId,
				adoptedAt: group.adoptedAt,
				command: origin.snapshot.command,
				cwd: origin.snapshot.cwd,
				outputFile: output.path,
				...(origin.snapshot.toolCallId ? { toolCallId: origin.snapshot.toolCallId } : {}),
				taskId: id,
			});
		} catch (error) {
			console.warn("Failed to record detached process group.", error);
		}
	};

	const resumeDetachedGroups = async (): Promise<void> => {
		const reattach = host.processOperations.reattach;
		if (!registry || !reattach) return;
		let records: readonly DetachedProcessRecord[];
		try {
			records = registry.list();
		} catch (error) {
			console.warn("Failed to read detached process groups.", error);
			return;
		}
		await Promise.all(
			records.map(async (record) => {
				// 服务同步发布，不能在异步探测结束前把既有组的槽位借给新命令。
				const release = host.commandSession?.adopt();
				let group: DetachedProcessGroup | undefined;
				try {
					group = await reattach.call(host.processOperations, record);
				} catch (error) {
					console.warn("Failed to reattach detached process group.", error);
				}
				// The group keeps the id the conversation already knows when the task store recorded it.
				const recorded = record.taskId ? archived.get(record.taskId) : undefined;
				if (!group) {
					release?.();
					forgetDetachedGroup(record.processGroupId, host);
					if (recorded?.snapshot.status === "running") {
						recorded.snapshot = endInterruptedSnapshot(recorded.snapshot);
						persistSnapshot(recorded.snapshot, host);
					}
					return;
				}
				if (disposed || draining) {
					release?.();
					group.release();
					return;
				}
				const id = recorded ? recorded.snapshot.id : nextTaskId();
				if (recorded) archived.delete(id);
				else if (registry && record.taskId !== id) {
					try {
						registry.record({ ...record, taskId: id });
					} catch (error) {
						console.warn("Failed to record detached process group.", error);
					}
				}
				try {
					const output = reopenRecordedOutput(record.outputFile, id);
					trackDetachedGroup(id, group, record, { output, notify: false, owner: initialOwner, release });
				} catch (error) {
					group.release();
					release?.();
					console.warn("Failed to resume detached process output.", error);
				}
			}),
		);
	};

	const stop = (taskId: string, reason?: BackgroundCommandStopReason): boolean => {
		const task = tasks.get(taskId);
		if (!task || task.ended || task.stopping) return false;
		task.stopping = true;
		if (reason) task.stopReason = reason;
		task.process.stop();
		return true;
	};

	restoreRecordedTasks();
	const reattached = resumeDetachedGroups();
	const releaseGroup = (task: BackgroundCommandTask) => {
		if (!task.detachedGroup || task.stopping) return false;
		task.detachedGroup.release();
		if (task.outputTimer) clearTimeout(task.outputTimer);
		task.output.close();
		task.release?.();
		tasks.delete(task.snapshot.id);
		return true;
	};

	return {
		spawn(options: SpawnBackgroundCommandOptions): BackgroundCommandSnapshot {
			if (disposed || draining) throw new Error("Command host is closed");
			const release = host.commandSession?.take(options);
			let opened: BackgroundCommandOutput | undefined;
			try {
				const id = nextTaskId();
				const foreground = options.notifyOnlyIfPromoted ?? false;
				// Foreground output stays temporary: the tool result already carries what the model sees.
				const owner: TaskOwner = {
					sessionId: current(),
					taskStore: taskStore?.bindCurrent?.() ?? taskStore,
					detachedProcessRegistry: registry?.bindCurrent?.() ?? registry,
				};
				const output = foreground ? host.outputStore.create(id) : createTaskOutput(id, owner);
				opened = output;
				const initialSnapshot: BackgroundCommandSnapshot = {
					id,
					command: options.command,
					cwd: options.cwd,
					status: "running",
					outputFile: output.path,
					exitCode: undefined,
					startedAt: Date.now(),
					toolCallId: options.toolCallId,
					tail: "",
				};
				let task: BackgroundCommandTask | undefined;
				const process = host.processOperations.spawn({
					command: options.command,
					cwd: options.cwd,
					env: options.env,
					onOutput: (text) => {
						if (task) appendOutput(task, text);
					},
					onExit: (exitCode) => {
						if (!task) return;
						finish(task, exitCode === undefined ? "killed" : exitCode === 0 ? "completed" : "failed", exitCode);
					},
					onError: (error) => {
						if (!task) return;
						appendOutput(
							task,
							`\n${task.stopping ? "Could not verify command termination" : "Failed to spawn command"}: ${error.message}\n`,
						);
						finish(task, "failed", undefined);
					},
					onDetached: (group) => {
						if (task && !task.ended) adoptDetachedGroup(task, group);
						else group.release();
					},
				});
				task = {
					owner,
					snapshot: initialSnapshot,
					release,
					process,
					output,
					readOffset: 0,
					writtenBytes: 0,
					ended: false,
					notified: false,
					foreground,
					onForegroundUpdate: options.onForegroundUpdate,
					notifyOnExit: true,
					waiters: [],
				};
				tasks.set(id, task);
				if (!task.foreground) {
					persistSnapshot(task.snapshot, task.owner);
					emit({ type: "task_started", task: { ...initialSnapshot } });
				}
				return { ...initialSnapshot };
			} catch (error) {
				opened?.close();
				release?.();
				throw error;
			}
		},
		subscribe(listener) {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		subscribeNotifications(listener) {
			notificationListeners.push(listener);
			return () => {
				const index = notificationListeners.indexOf(listener);
				if (index >= 0) notificationListeners.splice(index, 1);
			};
		},
		async wait(taskId, options) {
			const task = tasks.get(taskId);
			if (!task || !visible(task)) throw new Error(`Background task "${taskId}" not found.`);
			const completedResult = () => {
				const snapshot = { ...task.snapshot };
				if (!task.foreground) return { stillRunning: false, snapshot };
				tasks.delete(taskId);
				// 短输出在内存中已完整，避免为读取刚结束的命令再打开日志文件。
				const inlineOutput =
					Buffer.byteLength(snapshot.tail, "utf-8") === task.writtenBytes ? snapshot.tail : task.output.read(0);
				return { stillRunning: false, snapshot, inlineOutput };
			};
			if (task.ended) return completedResult();
			const abort = (): void => {
				if (task.foreground) {
					task.onForegroundUpdate = undefined;
					task.waiters.push(() => tasks.delete(taskId));
				}
				stop(taskId);
			};
			if (options.signal?.aborted) {
				abort();
				throw new Error("aborted");
			}

			const stillRunning = await new Promise<boolean>((resolve, reject) => {
				let settled = false;
				let timer: ReturnType<typeof setTimeout>;
				const cleanup = (): void => {
					options.signal?.removeEventListener("abort", onAbort);
					clearTimeout(timer);
					const index = task.waiters.indexOf(onEnd);
					if (index >= 0) task.waiters.splice(index, 1);
				};
				const settle = (timedOut: boolean): void => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(timedOut);
				};
				const onEnd = (): void => settle(false);
				const onAbort = (): void => {
					if (settled) return;
					settled = true;
					cleanup();
					abort();
					reject(new Error("aborted"));
				};

				timer = setTimeout(() => settle(true), Math.max(0, options.maxMs));
				task.waiters.push(onEnd);
				options.signal?.addEventListener("abort", onAbort, { once: true });
				if (task.ended) settle(false);
			});
			if (!visible(task)) {
				abort();
				throw new Error("Command session changed");
			}
			if (!stillRunning || task.ended) return completedResult();
			if (task.foreground) {
				task.foreground = false;
				task.onForegroundUpdate = undefined;
				moveOutputIntoTaskStore(task);
				persistSnapshot(task.snapshot, task.owner);
				// 即使后续没有输出，也要在交接时立即发布已有的输出和原始启动时间。
				emit({ type: "task_started", task: { ...task.snapshot } });
			}
			return { stillRunning, snapshot: { ...task.snapshot } };
		},
		get(taskId) {
			const task = tasks.get(taskId) ?? archived.get(taskId);
			return task && visible(task) ? { ...task.snapshot } : undefined;
		},
		list() {
			return [...tasks.values()]
				.filter((task) => !task.foreground && visible(task))
				.map((task) => ({ ...task.snapshot }));
		},
		clearFinished() {
			let cleared = 0;
			for (const [taskId, task] of tasks) {
				if (!task.ended || task.foreground || !visible(task)) continue;
				tasks.delete(taskId);
				// Clearing only tidies the list; the model can still read the task by id.
				archived.set(taskId, {
					owner: task.owner,
					snapshot: task.snapshot,
					read: (offset) => task.output.read(offset),
					readOffset: task.readOffset,
				});
				cleared += 1;
			}
			if (cleared > 0) emit({ type: "tasks_cleared" });
			return cleared;
		},
		readOutput(taskId: string, options: ReadBackgroundCommandOutputOptions): string {
			const task = tasks.get(taskId);
			if (!task) {
				const record = archived.get(taskId);
				return record && visible(record) ? readArchivedOutput(record, options) : "";
			}
			if (!visible(task)) return "";
			const start = options.fromStart ? 0 : task.readOffset;
			if (options.advanceCursor) task.readOffset = task.writtenBytes;
			try {
				return task.output.read(start);
			} catch {
				return "";
			}
		},
		stop(taskId, reason) {
			const task = tasks.get(taskId);
			return !!task && visible(task) && stop(taskId, reason);
		},
		dispose() {
			disposed = true;
			for (const [id, task] of tasks) {
				if (task.ended) continue;
				if (!releaseGroup(task)) stop(id, "dispose");
			}
		},
		async shutdown() {
			draining++;
			try {
				const completions: Promise<void>[] = [];
				for (const [id, task] of tasks) {
					if (task.ended) continue;
					if (releaseGroup(task)) continue;
					completions.push(
						new Promise((resolve) => {
							task.waiters.push(resolve);
						}),
					);
					stop(id, "dispose");
				}
				await Promise.all([reattached, ...completions]);
			} finally {
				draining--;
			}
		},
	};
}

function readArchivedOutput(
	task: ArchivedBackgroundCommandTask | undefined,
	options: ReadBackgroundCommandOutputOptions,
): string {
	if (!task) return "";
	const start = options.fromStart ? 0 : task.readOffset;
	let chunk: string;
	try {
		chunk = task.read(start);
	} catch {
		// Same as a live task whose log is gone: there is nothing left to read.
		return "";
	}
	if (options.advanceCursor) task.readOffset = start + Buffer.byteLength(chunk, "utf-8");
	return chunk;
}

function taskNumber(taskId: string): number {
	const match = TASK_ID_PATTERN.exec(taskId);
	return match ? Number(match[1]) : 0;
}

/**
 * 沿用旧命令的中断标记。无法重新接管的组没有可验证的退出码，不推断成功。
 */
function endInterruptedSnapshot(snapshot: BackgroundCommandSnapshot): BackgroundCommandSnapshot {
	if (snapshot.kind === "detached-process") return { ...snapshot, status: "failed", endedBy: "dispose" };
	return { ...snapshot, status: "killed", endedBy: "dispose" };
}
