// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorBlockView, type ErrorBlockViewProps } from "./MessageBlockSegmentsView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const labels: ErrorBlockViewProps["labels"] = {
	title: "Reply interrupted",
	hint: "Try again",
	showDetail: "Show details",
	hideDetail: "Hide details",
	copy: "Copy",
	copied: "Copied",
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function renderCard(props: Partial<ErrorBlockViewProps>): Promise<HTMLDivElement> {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () =>
		root?.render(
			createElement(ErrorBlockView, {
				iconClass: "icon-[mdi--alert-circle-outline]",
				labels,
				detail: "503 service unavailable",
				expanded: false,
				onToggleExpanded: () => {},
				...props,
			}),
		),
	);
	return container;
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	root = undefined;
	container = undefined;
});

describe("ErrorBlockView primary action", () => {
	it("never offers to copy the local error or diagnostics without a redacted payload", async () => {
		const card = await renderCard({ expanded: true, diagnostics: "private-provider", detail: "private message" });
		expect(card.textContent).toContain("private message");
		expect(card.querySelector('[aria-label="Copy"]')).toBeNull();
	});

	it("places the primary action beside the title row and runs it on click", async () => {
		let clicks = 0;
		const card = await renderCard({
			primaryAction: {
				label: "Resume",
				pendingLabel: "Resuming",
				title: "Continue",
				pending: false,
				onClick: () => {
					clicks += 1;
				},
			},
		});

		const button = card.querySelector<HTMLButtonElement>("[data-error-primary-action]");
		expect(button?.textContent).toBe("Resume");
		expect(button?.title).toBe("Continue");
		await act(async () => button?.click());
		expect(clicks).toBe(1);
	});

	it("keeps the idle label and disabled reason without allowing resume or announcing progress", async () => {
		let clicks = 0;
		const card = await renderCard({
			primaryAction: {
				label: "Resume",
				pendingLabel: "Resuming",
				title: "A newer reply is available",
				disabled: true,
				pending: false,
				onClick: () => {
					clicks += 1;
				},
			},
		});

		const button = card.querySelector<HTMLButtonElement>("[data-error-primary-action]");
		expect(button?.disabled).toBe(true);
		expect(button?.title).toBe("A newer reply is available");
		expect(button?.textContent).toBe("Resume");
		expect(button?.hasAttribute("aria-busy")).toBe(false);
		await act(async () => button?.click());
		expect(clicks).toBe(0);
	});

	it("is disabled and busy while pending", async () => {
		const card = await renderCard({
			primaryAction: { label: "Resume", pendingLabel: "Resuming", pending: true, onClick: () => {} },
		});

		const button = card.querySelector<HTMLButtonElement>("[data-error-primary-action]");
		expect(button?.textContent).toBe("Resuming");
		expect(button?.disabled).toBe(true);
		expect(button?.getAttribute("aria-busy")).toBe("true");
	});

	it("renders no primary action without one or in export", async () => {
		const plain = await renderCard({});
		expect(plain.querySelector("[data-error-primary-action]")).toBeNull();
		await act(async () => root?.unmount());
		container?.remove();

		const exported = await renderCard({
			exportMode: true,
			primaryAction: { label: "Resume", pendingLabel: "Resuming", pending: false, onClick: () => {} },
		});
		expect(exported.querySelector("[data-error-primary-action]")).toBeNull();
	});
});
