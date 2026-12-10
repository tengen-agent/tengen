// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
	acquireBrowserOcclusion,
	getBrowserOcclusionCount,
	hasIntersectingDomOverlay,
	rectsIntersect,
} from "./browser-occlusion";

afterEach(() => {
	document.body.innerHTML = "";
});

describe("browser occlusion coordination", () => {
	it("ref-counts multiple overlapping occlusion owners safely", () => {
		expect(getBrowserOcclusionCount()).toBe(0);
		const releaseA = acquireBrowserOcclusion();
		const releaseB = acquireBrowserOcclusion();
		expect(getBrowserOcclusionCount()).toBe(2);

		releaseA();
		expect(getBrowserOcclusionCount()).toBe(1);
		// Idempotent double release does not underflow.
		releaseA();
		expect(getBrowserOcclusionCount()).toBe(1);

		releaseB();
		expect(getBrowserOcclusionCount()).toBe(0);
	});

	it("detects intersecting popovers and open modals while ignoring non-overlapping side popovers", () => {
		const viewport = document.createElement("div");
		viewport.getBoundingClientRect = () =>
			({
				left: 600,
				top: 80,
				right: 1200,
				bottom: 780,
				width: 600,
				height: 700,
				x: 600,
				y: 80,
				toJSON: () => ({}),
			}) as DOMRect;
		document.body.appendChild(viewport);

		expect(hasIntersectingDomOverlay(viewport)).toBe(false);

		// Popover far on the left does not intersect the browser viewport.
		const leftPopover = document.createElement("div");
		leftPopover.setAttribute("data-radix-popper-content-wrapper", "");
		leftPopover.getBoundingClientRect = () =>
			({
				left: 20,
				top: 100,
				right: 220,
				bottom: 300,
				width: 200,
				height: 200,
				x: 20,
				y: 100,
				toJSON: () => ({}),
			}) as DOMRect;
		document.body.appendChild(leftPopover);
		expect(hasIntersectingDomOverlay(viewport)).toBe(false);

		// Popover overlapping the browser viewport triggers occlusion.
		const overlappingPopover = document.createElement("div");
		overlappingPopover.setAttribute("data-radix-popper-content-wrapper", "");
		overlappingPopover.getBoundingClientRect = () =>
			({
				left: 550,
				top: 120,
				right: 750,
				bottom: 320,
				width: 200,
				height: 200,
				x: 550,
				y: 120,
				toJSON: () => ({}),
			}) as DOMRect;
		document.body.appendChild(overlappingPopover);
		expect(hasIntersectingDomOverlay(viewport)).toBe(true);

		overlappingPopover.remove();
		expect(hasIntersectingDomOverlay(viewport)).toBe(false);

		// Open modal dialog always triggers occlusion.
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		dialog.getBoundingClientRect = () =>
			({
				left: 300,
				top: 200,
				right: 900,
				bottom: 600,
				width: 600,
				height: 400,
				x: 300,
				y: 200,
				toJSON: () => ({}),
			}) as DOMRect;
		document.body.appendChild(dialog);
		expect(hasIntersectingDomOverlay(viewport)).toBe(true);
	});

	it("evaluates rectangle intersection boundaries accurately", () => {
		expect(
			rectsIntersect({ left: 0, top: 0, right: 10, bottom: 10 }, { left: 10, top: 0, right: 20, bottom: 10 }),
		).toBe(false);
		expect(
			rectsIntersect({ left: 0, top: 0, right: 11, bottom: 10 }, { left: 10, top: 0, right: 20, bottom: 10 }),
		).toBe(true);
	});
});
