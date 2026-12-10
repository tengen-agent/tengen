import type { WebContents } from "electron";
import { z } from "zod";
import {
	type BrowserCaptureApi,
	type BrowserCaptureFrame,
	browserCaptureTargetSchema,
	captureElementSchema,
	captureRectSchema,
} from "../../shared/browser-capture.js";
import { captureWebContentsBitmap } from "../builtin-browser/capture-bitmap.js";

const pointSchema = z.object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() });
const scrollSchema = z.object({
	x: z.number().finite().min(-12000).max(12000),
	y: z.number().finite().min(-12000).max(12000),
	point: pointSchema,
});
const inspectionSchema = z.object({
	url: z.string().max(8192),
	title: z.string().max(500),
	viewport: z.object({ width: z.number().positive().max(12000), height: z.number().positive().max(12000) }),
	elements: z.array(z.object({ rect: captureRectSchema, element: captureElementSchema })).max(64),
});

export interface BrowserCaptureHostPort {
	resolveWebContents(workspaceId: string, tabId: string): WebContents | null;
	withStableViewport<T>(workspaceId: string, tabId: string, operation: (wc: WebContents) => Promise<T>): Promise<T>;
	captureFrozenFrame(workspaceId: string, tabId: string, format?: "png" | "jpeg"): Promise<BrowserCaptureFrame | null>;
}

/** Runs only in an isolated guest world; no Node or host bridge is exposed to the page. */
function inspectPage(x: number, y: number) {
	let hit = document.elementFromPoint(x, y);
	while (hit?.shadowRoot) {
		const inner = hit.shadowRoot.elementFromPoint(x, y);
		if (!inner || inner === hit) break;
		hit = inner;
	}
	const interactive = hit?.closest("button,a[href],input,select,textarea,[role=button],[role=link]");
	let current = interactive ?? hit;
	const elements = [];
	while (current && elements.length < 64) {
		const bounds = current.getBoundingClientRect();
		const left = Math.max(0, bounds.left),
			top = Math.max(0, bounds.top);
		const width = Math.min(innerWidth, bounds.right) - left;
		const height = Math.min(innerHeight, bounds.bottom) - top;
		if (width > 0 && height > 0) {
			let text = "";
			if (!current.closest("input,textarea,select,[contenteditable]")) {
				const walker = document.createTreeWalker(current, NodeFilter.SHOW_TEXT);
				let node = walker.nextNode(),
					visited = 0;
				while (node && text.length < 500 && visited++ < 2000) {
					const parent = node.parentElement;
					if (
						parent &&
						!parent.closest("input,textarea,select,[contenteditable],script,style,[hidden],[aria-hidden=true]") &&
						parent.getClientRects().length > 0 &&
						getComputedStyle(parent).visibility !== "hidden"
					)
						text += ` ${node.textContent ?? ""}`;
					node = walker.nextNode();
				}
				text = text.replace(/\s+/g, " ").trim().slice(0, 500);
			}
			const testId = current.getAttribute("data-testid");
			const locator = current.id
				? `#${CSS.escape(current.id)}`
				: testId
					? `[data-testid=${JSON.stringify(testId)}]`
					: current.tagName.toLowerCase();
			elements.push({
				rect: { x: left, y: top, width, height },
				element: { tag: current.tagName.toLowerCase().slice(0, 80), text, locator: locator.slice(0, 300) },
			});
		}
		current = current.parentElement;
	}
	return {
		url: location.href.slice(0, 8192),
		title: document.title.slice(0, 500),
		viewport: { width: innerWidth, height: innerHeight },
		elements,
	};
}

function waitGuestAnimationFrame(): Promise<void> {
	return new Promise((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(finish, 120);
		requestAnimationFrame(() => requestAnimationFrame(finish));
	});
}

export class BrowserCaptureService implements BrowserCaptureApi {
	constructor(private readonly host: BrowserCaptureHostPort) {}

	private parseTarget(raw: unknown): { workspaceId: string; tabId: string } {
		const parsed = browserCaptureTargetSchema.safeParse(raw);
		if (!parsed.success) throw new Error("Invalid browser capture target");
		return parsed.data;
	}

	private resolveGuest(workspaceId: string, tabId: string): WebContents {
		const guest = this.host.resolveWebContents(workspaceId, tabId);
		if (!guest || guest.isDestroyed()) throw new Error("Untrusted or unavailable browser tab");
		return guest;
	}

	async inspect(rawTarget: unknown, point: unknown) {
		const { workspaceId, tabId } = this.parseTarget(rawTarget);
		const { x, y } = pointSchema.parse(point);
		const guest = this.resolveGuest(workspaceId, tabId);
		const result: unknown = await guest.executeJavaScriptInIsolatedWorld(999, [
			{ code: `(${inspectPage.toString()})(${x},${y})` },
		]);
		return inspectionSchema.parse(result);
	}

	async capture(rawTarget: unknown, expectedUrl: unknown) {
		const { workspaceId, tabId } = this.parseTarget(rawTarget);
		if (typeof expectedUrl !== "string") throw new Error("Browser page changed");
		return this.host.withStableViewport(workspaceId, tabId, async (guest) => {
			if (guest.isDestroyed() || guest.getURL() !== expectedUrl) throw new Error("Browser page changed");
			const captured = await captureWebContentsBitmap(guest, "png");
			if (guest.isDestroyed() || guest.getURL() !== expectedUrl) throw new Error("Browser page changed");
			if (
				!captured ||
				captured.width > 12000 ||
				captured.height > 12000 ||
				captured.width * captured.height > 64_000_000
			) {
				throw new Error("Browser screenshot is too large or empty");
			}
			return { data: captured.base64, width: captured.width, height: captured.height };
		});
	}

	async scroll(rawTarget: unknown, delta: unknown): Promise<BrowserCaptureFrame | null> {
		const { workspaceId, tabId } = this.parseTarget(rawTarget);
		const { x, y, point } = scrollSchema.parse(delta);
		return this.host.withStableViewport(workspaceId, tabId, async (guest) => {
			if (guest.isDestroyed()) throw new Error("Untrusted or unavailable browser tab");
			const zoom = guest.getZoomFactor();
			guest.sendInputEvent({
				type: "mouseWheel",
				x: Math.round(point.x * zoom),
				y: Math.round(point.y * zoom),
				deltaX: -x,
				deltaY: -y,
				canScroll: true,
			});
			await guest
				.executeJavaScriptInIsolatedWorld(999, [{ code: `(${waitGuestAnimationFrame.toString()})()` }])
				.catch(() => undefined);
			if (guest.isDestroyed()) return null;
			const captured = await captureWebContentsBitmap(guest, "jpeg", { quality: 80 });
			if (guest.isDestroyed() || !captured) return null;
			return {
				dataUrl: `data:image/jpeg;base64,${captured.base64}`,
				width: captured.width,
				height: captured.height,
				url: guest.getURL(),
			};
		});
	}
}
