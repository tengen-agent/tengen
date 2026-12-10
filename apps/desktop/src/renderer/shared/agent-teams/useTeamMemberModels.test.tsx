// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { useTeamMemberModels } from "./useTeamMemberModels";
import type { TeamMemberModelPreference } from "../../../shared/agent-team-member-model";

type Preferences = Readonly<Record<string, TeamMemberModelPreference>>;
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}
const pinned: Preferences = { member: { agentProfileId: "agent", modelKey: "p/fixed" } };
const list = vi.fn<() => Promise<Preferences>>();
const save = vi.fn<(_teamId?: unknown, _memberId?: unknown, _selection?: unknown) => Promise<Preferences>>();
let changed: Set<(teamId: string) => void>;

beforeEach(() => {
	list.mockReset().mockResolvedValue({});
	save.mockReset().mockResolvedValue(pinned);
	changed = new Set();
	Object.defineProperty(window, "tengen", {
		configurable: true,
		value: {
			agentTeams: {
				listMemberModels: list,
				setMemberModel: save,
				onChanged: () => () => undefined,
				onMemberModelsChanged: (listener: (teamId: string) => void) => {
					changed.add(listener);
					return () => changed.delete(listener);
				},
			},
		},
	});
});

function wrapper() {
	const store = createStore();
	return ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
}

it("shares saved settings across entrances and ignores a stale read completed after an edit", async () => {
	const stale = deferred<Preferences>();
	list.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({});
	const { result, unmount } = renderHook(
		() => ({ settings: useTeamMemberModels("team"), chat: useTeamMemberModels("team") }),
		{ wrapper: wrapper() },
	);
	await waitFor(() => expect(result.current.chat.state?.models).toEqual({}));
	await act(() => result.current.settings.select("member", { modelKey: "p/fixed" }));
	expect(result.current.chat.state?.models).toEqual(pinned);
	await act(async () => {
		stale.resolve({});
		await stale.promise;
	});
	expect(result.current.settings.state?.models).toEqual(pinned);
	expect(result.current.chat.state?.models).toEqual(pinned);
	unmount();
	expect(changed.size).toBe(0);
});

it("reloads an external change received while a save is pending", async () => {
	const pending = deferred<Preferences>();
	save.mockReturnValueOnce(pending.promise);
	const { result } = renderHook(() => useTeamMemberModels("team"), { wrapper: wrapper() });
	await waitFor(() => expect(result.current.state?.models).toEqual({}));
	const loaded = list.mock.calls.length;
	act(() => { for (const listener of changed) listener("other-team"); });
	expect(list.mock.calls.length).toBe(loaded);
	let saving!: Promise<void>;
	act(() => {
		saving = result.current.select("member", { modelKey: "p/fixed" });
	});
	expect(result.current.state?.saving).toBe(true);
	const external = { ...pinned, other: { agentProfileId: "other", modelKey: "p/other" } };
	list.mockResolvedValue(external);
	act(() => {
		for (const listener of changed) listener("team");
	});
	await act(async () => {
		pending.resolve(pinned);
		await saving;
	});
	expect(result.current.state?.models).toEqual(external);
	expect(result.current.state?.saving).toBe(false);
});

it("keeps a late response from a previous team out of the new team's settings", async () => {
	const old = deferred<Preferences>();
	list.mockReturnValueOnce(old.promise).mockResolvedValueOnce({});
	const { result, rerender } = renderHook(({ teamId }) => useTeamMemberModels(teamId), {
		initialProps: { teamId: "old" },
		wrapper: wrapper(),
	});
	rerender({ teamId: "new" });
	await waitFor(() => expect(result.current.state?.models).toEqual({}));
	await act(async () => {
		old.resolve(pinned);
		await old.promise;
	});
	expect(result.current.state?.models).toEqual({});
});

it("coalesces rapid concurrent saves for the same member without dropping later checkbox toggles", async () => {
	const first = deferred<Preferences>();
	const second = deferred<Preferences>();
	const sentSelections: Array<unknown> = [];
	const firstResult: Preferences = {
		member: { agentProfileId: "agent", leaderControl: { enabled: true, allowedModelKeys: ["p/a"] } },
	};
	const finalResult: Preferences = {
		member: { agentProfileId: "agent", leaderControl: { enabled: true, allowedModelKeys: ["p/a", "p/b", "p/c"] } },
	};
	save
		.mockImplementationOnce((_teamId: unknown, _memberId: unknown, selection: unknown) => {
			sentSelections.push(selection);
			return first.promise;
		})
		.mockImplementationOnce((_teamId: unknown, _memberId: unknown, selection: unknown) => {
			sentSelections.push(selection);
			return second.promise;
		});

	const { result } = renderHook(() => useTeamMemberModels("team"), { wrapper: wrapper() });
	await waitFor(() => expect(result.current.state?.models).toEqual({}));

	let inFlight!: Promise<void>;
	act(() => {
		inFlight = result.current.select("member", { leaderControl: { enabled: true, allowedModelKeys: ["p/a"] } });
		void result.current.select("member", { leaderControl: { enabled: true, allowedModelKeys: ["p/a", "p/b"] } });
		void result.current.select("member", {
			leaderControl: { enabled: true, allowedModelKeys: ["p/a", "p/b", "p/c"] },
		});
	});
	// Optimistic UI immediately reflects the latest toggle; intermediate selections are coalesced while first save is in flight.
	expect(result.current.state?.models?.member?.leaderControl?.allowedModelKeys).toEqual(["p/a", "p/b", "p/c"]);
	expect(sentSelections).toEqual([{ leaderControl: { enabled: true, allowedModelKeys: ["p/a"] } }]);

	await act(async () => {
		first.resolve(firstResult);
		await Promise.resolve();
	});
	expect(sentSelections).toEqual([
		{ leaderControl: { enabled: true, allowedModelKeys: ["p/a"] } },
		{ leaderControl: { enabled: true, allowedModelKeys: ["p/a", "p/b", "p/c"] } },
	]);

	await act(async () => {
		second.resolve(finalResult);
		await inFlight;
	});
	expect(result.current.state?.models).toEqual(finalResult);
	expect(result.current.state?.saving).toBe(false);
});
