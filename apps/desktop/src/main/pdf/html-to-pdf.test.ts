import { expect, it, vi } from "vitest";
import { renderHtmlFileToPdf } from "./html-to-pdf.js";

const state = vi.hoisted(() => ({ closed: false, files: new Map<string, Buffer>() }));
vi.mock("node:fs/promises", () => ({
	writeFile: async (path: string, data: Buffer) => {
		state.files.set(path, data);
	},
}));
vi.mock("electron", () => ({
	BrowserWindow: class {
		loadURL = vi.fn();
		webContents = {
			executeJavaScript: vi.fn(),
			printToPDF: async (options: Electron.PrintToPDFOptions) => Buffer.from(JSON.stringify(options.margins)),
		};
		close() {
			state.closed = true;
		}
	},
}));

it("passes only inch margins to Electron and closes the export window", async () => {
	const margins = { top: 0.2, bottom: 0.3, left: 0.4, right: 0.5 };
	await renderHtmlFileToPdf({ htmlPath: "source.html", outputPath: "output.pdf", margins });
	expect(JSON.parse(state.files.get("output.pdf")?.toString() ?? "null")).toEqual(margins);
	expect(state.closed).toBe(true);
});
