// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

interface MockMenuItemProps extends Omit<ComponentProps<"button">, "onSelect"> {
	onSelect?: (event: Event) => void;
}

vi.mock("@tengen-agent/ui/dropdown-menu", () => ({
	DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	DropdownMenuTrigger: () => null,
	DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
	DropdownMenuItem: ({ children, onSelect, disabled, ...props }: MockMenuItemProps) => (
		<button type="button" role="menuitem" disabled={disabled} onClick={() => onSelect?.({} as Event)} {...props}>
			{children}
		</button>
	),
	DropdownMenuSeparator: () => <hr />,
	DropdownMenuSub: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => (
		<button type="button" role="menuitem">
			{children}
		</button>
	),
	DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
}));

const { SessionContextMenuView } = await import("./SessionContextMenuView");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
	if (root) {
		act(() => root?.unmount());
		root = undefined;
	}
	container?.remove();
	container = undefined;
});

function renderMenu(element: ReactNode): HTMLElement {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	act(() => {
		root?.render(element);
	});
	return container;
}

describe("SessionContextMenuView", () => {
	it("places copySessionId after extraItems and before openInFolder and invokes onCopySessionId", () => {
		let copyTriggers = 0;
		const host = renderMenu(
			<SessionContextMenuView
				canDelete
				canRename
				extraItems={[{ kind: "item", id: "automation", label: "Automation", onSelect: vi.fn() }]}
				labels={{
					pin: "Pin",
					rename: "Rename",
					copySessionId: "Copy session ID",
					openInFolder: "Open folder",
					delete: "Delete",
				}}
				onClose={vi.fn()}
				onCopySessionId={() => {
					copyTriggers += 1;
				}}
				onDelete={vi.fn()}
				onOpenInFolder={vi.fn()}
				onRename={vi.fn()}
				onTogglePin={vi.fn()}
				x={12}
				y={24}
			/>,
		);

		const items = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
		expect(items.map((item) => item.textContent)).toEqual([
			"Pin",
			"Rename",
			"Automation",
			"Copy session ID",
			"Open folder",
			"Delete",
		]);

		const copyButton = items.find((item) => item.textContent === "Copy session ID");
		act(() => {
			copyButton?.click();
		});
		expect(copyTriggers).toBe(1);
	});

	it("omits copySessionId when onCopySessionId is not supplied", () => {
		const host = renderMenu(
			<SessionContextMenuView
				canDelete={false}
				canOpenInFolder={false}
				canRename={false}
				labels={{ pin: "Pin", rename: "Rename", openInFolder: "Open folder", delete: "Delete" }}
				onClose={vi.fn()}
				onDelete={vi.fn()}
				onOpenInFolder={vi.fn()}
				onRename={vi.fn()}
				onTogglePin={vi.fn()}
				x={0}
				y={0}
			/>,
		);

		const items = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
		expect(items.map((item) => item.textContent)).toEqual(["Pin"]);
	});
});
