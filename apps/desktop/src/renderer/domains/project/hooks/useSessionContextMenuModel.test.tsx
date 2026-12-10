// @vitest-environment jsdom
import { type AgentTeamSessionInfo, type SessionInfo, toastsAtom } from "@shared/store/atoms";
import { act, renderHook, waitFor } from "@testing-library/react";
import { getDefaultStore, Provider } from "jotai";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionContextMenuModel } from "./useSessionContextMenuModel";

const navigateMock = vi.fn();

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigateMock,
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		id: "session-uuid-123",
		path: "/work/app/.tengen/sessions/session-uuid-123.conversation.jsonl",
		cwd: "/work/app",
		firstMessage: "hello",
		modifiedAt: 100,
		...overrides,
	};
}

function makeTeamSession(overrides: Partial<AgentTeamSessionInfo> = {}): AgentTeamSessionInfo {
	return {
		kind: "agent-team",
		id: "team-session-456",
		teamId: "team-1",
		teamSessionId: "team-session-456",
		sessionTitle: "Release Team",
		memberAvatarUrls: [],
		path: "/work/app/.tengen/teams/team-session-456.conversation.jsonl",
		cwd: "/work/app",
		firstMessage: "Release Team",
		modifiedAt: 200,
		...overrides,
	};
}

function wrapper({ children }: PropsWithChildren): JSX.Element {
	return <Provider store={getDefaultStore()}>{children}</Provider>;
}

const originalClipboard = navigator.clipboard;

beforeEach(() => {
	getDefaultStore().set(toastsAtom, []);
	navigateMock.mockReset();
});

afterEach(() => {
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: originalClipboard,
	});
	vi.restoreAllMocks();
});

describe("useSessionContextMenuModel copy session id", () => {
	it("copies the session id, closes the menu, and pushes a success toast", async () => {
		let clipboardText = "";
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					clipboardText = text;
				},
			},
		});
		let closedCount = 0;

		const { result } = renderHook(
			() =>
				useSessionContextMenuModel(
					makeSession(),
					true,
					false,
					() => {
						closedCount += 1;
					},
					vi.fn(),
				),
			{ wrapper },
		);

		expect(result.current.labels.copySessionId).toBe("contextMenu.copySessionId");
		expect(result.current.onCopySessionId).toBeTypeOf("function");

		act(() => {
			result.current.onCopySessionId?.();
		});

		expect(closedCount).toBe(1);
		await waitFor(() => {
			expect(clipboardText).toBe("session-uuid-123");
			expect(getDefaultStore().get(toastsAtom)).toEqual([
				expect.objectContaining({ variant: "success", message: "contextMenu.sessionIdCopied" }),
			]);
		});
	});

	it("keeps copySessionId available for read-only and remote SSH sessions", async () => {
		let clipboardText = "";
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					clipboardText = text;
				},
			},
		});

		const { result } = renderHook(
			() =>
				useSessionContextMenuModel(
					makeSession({ id: "remote-session-789", cwd: "ssh://devbox/srv/repo" }),
					false,
					false,
					vi.fn(),
					vi.fn(),
				),
			{ wrapper },
		);

		expect(result.current.canRename).toBe(false);
		expect(result.current.canDelete).toBe(false);
		expect(result.current.canOpenInFolder).toBe(false);
		expect(result.current.labels.copySessionId).toBe("contextMenu.copySessionId");

		act(() => {
			result.current.onCopySessionId?.();
		});

		await waitFor(() => {
			expect(clipboardText).toBe("remote-session-789");
		});
	});

	it("copies teamSessionId for agent-team sessions", async () => {
		let clipboardText = "";
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					clipboardText = text;
				},
			},
		});

		const { result } = renderHook(
			() => useSessionContextMenuModel(makeTeamSession(), true, false, vi.fn(), vi.fn()),
			{ wrapper },
		);

		act(() => {
			result.current.onCopySessionId?.();
		});

		await waitFor(() => {
			expect(clipboardText).toBe("team-session-456");
		});
	});

	it("shows an error toast when clipboard writing fails", async () => {
		const warnings: unknown[][] = [];
		vi.spyOn(console, "warn").mockImplementation((...args) => {
			warnings.push(args);
		});
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async () => {
					throw new Error("clipboard denied");
				},
			},
		});
		const execCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
		Object.defineProperty(document, "execCommand", {
			configurable: true,
			value: () => false,
		});

		try {
			const { result } = renderHook(
				() => useSessionContextMenuModel(makeSession(), true, false, vi.fn(), vi.fn()),
				{ wrapper },
			);

			act(() => {
				result.current.onCopySessionId?.();
			});

			await waitFor(() => {
				expect(getDefaultStore().get(toastsAtom)).toEqual([
					expect.objectContaining({ variant: "error", message: "contextMenu.copySessionIdFailed" }),
				]);
			});
			expect(warnings).toHaveLength(1);
		} finally {
			if (execCommandDescriptor) {
				Object.defineProperty(document, "execCommand", execCommandDescriptor);
			} else {
				delete (document as Partial<Document>).execCommand;
			}
		}
	});

	it("hides copySessionId when session id is blank", () => {
		const { result } = renderHook(
			() => useSessionContextMenuModel(makeSession({ id: "   " }), true, false, vi.fn(), vi.fn()),
			{ wrapper },
		);

		expect(result.current.labels.copySessionId).toBeUndefined();
		expect(result.current.onCopySessionId).toBeUndefined();
	});
});
