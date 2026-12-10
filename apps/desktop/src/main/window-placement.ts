import { join } from "node:path";
import { atomicWriteJSONAsync } from "@tengen/toolkit/atomic-write";
import { createVersionedJsonConfigStore } from "@tengen/toolkit/config-store";
import { app } from "electron";
import { getAppLogger } from "./logger.js";

interface WindowPlacement {
	readonly mainBounds?: Readonly<Electron.Rectangle>;
	readonly petPosition?: Readonly<Electron.Point>;
}

const SAVE_DELAY_MS = 250;

function isNativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;
}

function readPoint(value: unknown): Electron.Point | undefined {
	if (!value || typeof value !== "object" || !("x" in value) || !("y" in value)) return undefined;
	const { x, y } = value;
	return isNativeInteger(x) && isNativeInteger(y) ? { x, y } : undefined;
}

function readBounds(value: unknown): Electron.Rectangle | undefined {
	const position = readPoint(value);
	if (!position || !value || typeof value !== "object" || !("width" in value) || !("height" in value))
		return undefined;
	const { width, height } = value;
	if (!isNativeInteger(width) || !isNativeInteger(height) || width <= 0 || height <= 0) return undefined;
	if (!isNativeInteger(position.x + width) || !isNativeInteger(position.y + height)) return undefined;
	return { ...position, width, height };
}

function normalizePlacement(value: unknown): WindowPlacement {
	if (!value || typeof value !== "object") return {};
	return {
		mainBounds: readBounds("mainBounds" in value ? value.mainBounds : undefined),
		petPosition: readPoint("petPosition" in value ? value.petPosition : undefined),
	};
}

function createStore() {
	return createVersionedJsonConfigStore({
		path: join(app.getPath("userData"), "window-placement.json"),
		name: "window placement",
		normalize: normalizePlacement,
		writeJson: atomicWriteJSONAsync,
		logger: getAppLogger("window-placement"),
	});
}

let store: ReturnType<typeof createStore> | undefined;
let placement: WindowPlacement | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let pending: WindowPlacement | undefined;
let writes = Promise.resolve();

export function readWindowPlacement(): WindowPlacement {
	store ??= createStore();
	placement ??= store.readSync();
	return placement;
}

export function rememberWindowPlacement(update: WindowPlacement): void {
	placement = { ...readWindowPlacement(), ...update };
	pending = placement;
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => void flushWindowPlacement(), SAVE_DELAY_MS);
}

export function flushWindowPlacement(): Promise<void> {
	clearTimeout(saveTimer);
	saveTimer = undefined;
	const snapshot = pending;
	const target = store;
	if (snapshot && target) {
		pending = undefined;
		// Do not let slower writes overtake a newer snapshot (including on Windows rename retries).
		writes = writes
			.then(() => target.write(snapshot))
			.catch(() => {
				// The store logs the error. Keep the latest snapshot available for a later flush.
				if (placement === snapshot) pending = snapshot;
			});
	}
	return writes;
}
