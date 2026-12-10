import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => ({ userData: "", secondaryConnected: true, cursor: { x: 0, y: 0 } }));
const primary = { x: 0, y: 0, width: 1440, height: 900 };
const secondary = { x: -1280, y: 0, width: 1280, height: 960 };
const mainBounds = { x: -1100, y: 120, width: 960, height: 680 };
const petPosition = { x: -600, y: 340 };

vi.mock("electron", () => {
	const displayAt = ({ x }: Electron.Point) => ({
		workArea: desktop.secondaryConnected && x < 0 ? secondary : primary,
	});
	const screen = Object.assign(new EventEmitter(), {
		getPrimaryDisplay: () => ({ workArea: primary }),
		getDisplayMatching: displayAt,
		getDisplayNearestPoint: displayAt,
		getCursorScreenPoint: () => desktop.cursor,
	});
	return {
		app: { isPackaged: false, getPath: () => desktop.userData },
		nativeTheme: { shouldUseDarkColors: false },
		screen,
		BrowserWindow: class extends EventEmitter {
			private bounds: Electron.Rectangle;
			private normalBounds: Electron.Rectangle;
			private destroyed = false;
			readonly webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });

			constructor({ x = 0, y = 0, width = 800, height = 600 }: Electron.BrowserWindowConstructorOptions) {
				super();
				this.bounds = { x, y, width, height };
				this.normalBounds = this.bounds;
			}

			getBounds() {
				return { ...this.bounds };
			}

			getNormalBounds() {
				return { ...this.normalBounds };
			}

			isMinimized() {
				return false;
			}

			maximize() {
				this.bounds = displayAt(this.normalBounds).workArea;
				this.emit("resize");
			}

			setBounds(bounds: Electron.Rectangle) {
				const previous = this.bounds;
				this.bounds = { ...bounds };
				this.normalBounds = this.bounds;
				if (previous.x !== bounds.x || previous.y !== bounds.y) this.emit("move");
				if (previous.width !== bounds.width || previous.height !== bounds.height) this.emit("resize");
			}

			isDestroyed() {
				return this.destroyed;
			}

			destroy() {
				this.destroyed = true;
				this.emit("closed");
			}

			isVisible() {
				return false;
			}

			setIgnoreMouseEvents() {}
			setAlwaysOnTop() {}
			setVisibleOnAllWorkspaces() {}
			async loadURL() {}
		},
	};
});

vi.mock("../shared/feature-flags.js", () => ({ isSpeechInputBuildEnabled: () => false }));
vi.mock("./app-icon/app-icon-service.js", () => ({ getWindowIconOverride: () => undefined }));
vi.mock("./app-monitor/app-monitor-service.js", () => ({ setAppMonitorWindowVisible() {} }));
vi.mock("./builtin-browser/index.js", () => ({
	configureBuiltinBrowserHost: () => ({ setWindow() {} }),
	peekBuiltinBrowserHost: () => undefined,
}));
vi.mock("./devtools-policy.js", () => ({ isDevToolsAllowed: () => false }));
vi.mock("./i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("./ipc/fs.js", () => ({ allowProjectRoot() {} }));
vi.mock("./logger.js", () => ({ getAppLogger: () => ({ info() {}, debug() {}, warn() {}, error() {} }) }));
vi.mock("./media-protocol.js", () => ({ MEDIA_PROTOCOL_SCHEME: "tengen-media" }));
vi.mock("./pet-config-store.js", async () => {
	const { DEFAULT_PET_CONFIG } = await import("../shared/pet-config.js");
	return { readPetConfigSync: () => ({ ...DEFAULT_PET_CONFIG, enabled: true }) };
});
vi.mock("./speech-input/media-permissions.js", () => ({ configureMainWindowMediaPermissions() {} }));
vi.mock("./ui-zoom/ui-zoom-service.js", () => ({
	attachUiZoom() {},
	getInitialTrafficLightPosition: () => undefined,
	getUiZoomFactor: () => 1,
}));

beforeEach(async () => {
	desktop.userData = await mkdtemp(join(process.cwd(), ".window-placement-test-"));
	desktop.secondaryConnected = true;
	desktop.cursor = { x: 0, y: 0 };
	vi.resetModules();
});

afterEach(async () => {
	await rm(desktop.userData, { recursive: true, force: true });
});

async function seedPlacement(value: unknown): Promise<void> {
	await writeFile(join(desktop.userData, "window-placement.json"), JSON.stringify(value));
}

describe("desktop window placement", () => {
	it("remembers a main-window move and resize and a pet drag across an immediate quit and restart", async () => {
		const { createWindow } = await import("./window-manager.js");
		const { initializePetWindow, beginPetWindowMove, movePetWindow, endPetWindowMove } = await import(
			"./pet-window.js"
		);
		const { flushWindowPlacement } = await import("./window-placement.js");
		const main = createWindow();
		const pet = initializePetWindow();

		main.setBounds({ ...main.getBounds(), x: mainBounds.x, y: mainBounds.y });
		const earlierWrite = flushWindowPlacement();
		main.setBounds(mainBounds);
		main.maximize();
		desktop.cursor = { x: 1200, y: 660 };
		beginPetWindowMove();
		desktop.cursor = { x: -596, y: 344 };
		movePetWindow();
		endPetWindowMove();
		await Promise.all([earlierWrite, flushWindowPlacement()]);
		main.destroy();
		pet?.destroy();

		vi.resetModules();
		const restartedMain = (await import("./window-manager.js")).createWindow();
		const restartedPet = (await import("./pet-window.js")).initializePetWindow();
		expect(restartedMain.getBounds()).toEqual(mainBounds);
		expect(restartedPet?.getBounds()).toEqual({ ...petPosition, width: 220, height: 220 });
		restartedMain.destroy();
		restartedPet?.destroy();
	});

	it("opens the main window with the previously saved size and position on the secondary display", async () => {
		await seedPlacement({ mainBounds });
		const { createWindow } = await import("./window-manager.js");
		const main = createWindow();
		expect(main.getBounds()).toEqual(mainBounds);
		main.destroy();
	});

	it("shows the pet at its previously saved position on the secondary display", async () => {
		await seedPlacement({ petPosition });
		const { initializePetWindow } = await import("./pet-window.js");
		const pet = initializePetWindow();
		expect(pet?.getBounds()).toEqual({ ...petPosition, width: 220, height: 220 });
		pet?.destroy();
	});

	it("keeps both windows visible when the saved display was disconnected", async () => {
		desktop.secondaryConnected = false;
		await seedPlacement({ mainBounds: { ...mainBounds, height: 960 }, petPosition });
		const main = (await import("./window-manager.js")).createWindow();
		const pet = (await import("./pet-window.js")).initializePetWindow();
		expect(main.getBounds()).toEqual({ x: 0, y: 0, width: 960, height: 900 });
		expect(pet?.getBounds()).toEqual({ x: 0, y: 340, width: 220, height: 220 });
		main.destroy();
		pet?.destroy();
	});

	it("falls back for an invalid main-window record without discarding a valid pet position", async () => {
		await seedPlacement({ mainBounds: { ...mainBounds, x: 2 ** 40 }, petPosition });
		const main = (await import("./window-manager.js")).createWindow();
		const pet = (await import("./pet-window.js")).initializePetWindow();
		expect(main.getBounds()).toMatchObject({ width: 1280, height: 800 });
		expect(pet?.getBounds()).toMatchObject(petPosition);
		main.destroy();
		pet?.destroy();
	});
});
