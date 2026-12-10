import type { Getter, Setter } from "jotai";
import { atom } from "jotai";
import type { TeamMemberModelPreference, TeamMemberModelSelection } from "../../../shared/agent-team-member-model";

export interface TeamMemberModelsState {
	readonly models?: Readonly<Record<string, TeamMemberModelPreference>>;
	readonly loading: boolean;
	readonly saving: boolean;
	readonly error?: string;
	readonly generation: number;
	readonly refreshRequested?: boolean;
	/** 正在保存期间收到的后续保存请求（按 memberId 合并为最新目标），当前保存完成后串行落盘。 */
	readonly pendingSaves?: Readonly<Record<string, TeamMemberModelSelection | null>>;
}

export const teamMemberModelsAtom = atom<Readonly<Record<string, TeamMemberModelsState>>>({});

type ModelAction =
	| { readonly teamId: string; readonly kind: "load" }
	| {
			readonly teamId: string;
			readonly kind: "save";
			readonly memberId: string;
			readonly selection: TeamMemberModelSelection | null;
	  };

function applyOptimisticSelection(
	base: Readonly<Record<string, TeamMemberModelPreference>> | undefined,
	memberId: string,
	selection: TeamMemberModelSelection | null,
): Readonly<Record<string, TeamMemberModelPreference>> | undefined {
	if (!base) return base;
	const next = { ...base };
	if (selection) {
		next[memberId] = {
			...selection,
			agentProfileId: base[memberId]?.agentProfileId ?? "",
		};
	} else {
		delete next[memberId];
	}
	return next;
}

function applyOptimisticPendingSaves(
	base: Readonly<Record<string, TeamMemberModelPreference>> | undefined,
	pending: Readonly<Record<string, TeamMemberModelSelection | null>> | undefined,
): Readonly<Record<string, TeamMemberModelPreference>> | undefined {
	if (!base || !pending) return base;
	let next: Readonly<Record<string, TeamMemberModelPreference>> | undefined = base;
	for (const [memberId, selection] of Object.entries(pending)) {
		next = applyOptimisticSelection(next, memberId, selection);
	}
	return next;
}

/** All entrances share the same saved preferences; stale reads cannot undo a newer edit. */
async function updateTeamMemberModels(get: Getter, set: Setter, action: ModelAction): Promise<void> {
	const { teamId } = action;
	const previous = get(teamMemberModelsAtom)[teamId];
	if (previous?.saving) {
		if (action.kind === "load") {
			set(teamMemberModelsAtom, (states) => ({
				...states,
				[teamId]: { ...previous, refreshRequested: true },
			}));
			return;
		}
		const pendingSaves = { ...(previous.pendingSaves ?? {}), [action.memberId]: action.selection };
		set(teamMemberModelsAtom, (states) => ({
			...states,
			[teamId]: {
				...previous,
				models: applyOptimisticSelection(previous.models, action.memberId, action.selection),
				pendingSaves,
			},
		}));
		return;
	}
	const generation = (previous?.generation ?? 0) + 1;
	let lastConfirmedModels = previous?.models;
	set(teamMemberModelsAtom, (states) => ({
		...states,
		[teamId]: {
			models:
				action.kind === "save"
					? applyOptimisticSelection(previous?.models, action.memberId, action.selection)
					: previous?.models,
			generation,
			loading: action.kind === "load",
			saving: action.kind === "save",
		},
	}));

	let refreshRequested = false;
	try {
		if (action.kind === "load") {
			const models = await window.tengen.agentTeams.listMemberModels(teamId);
			refreshRequested = get(teamMemberModelsAtom)[teamId]?.refreshRequested === true;
			set(teamMemberModelsAtom, (states) =>
				states[teamId]?.generation !== generation
					? states
					: {
							...states,
							[teamId]: { models, generation, loading: false, saving: false },
						},
			);
		} else {
			let currentMemberId = action.memberId;
			let currentSelection = action.selection;
			let serverModels: Readonly<Record<string, TeamMemberModelPreference>>;
			for (;;) {
				serverModels = await window.tengen.agentTeams.setMemberModel(teamId, currentMemberId, currentSelection);
				lastConfirmedModels = serverModels;
				const latest = get(teamMemberModelsAtom)[teamId];
				if (latest?.generation !== generation) return;
				const queuedEntries = Object.entries(latest.pendingSaves ?? {});
				if (queuedEntries.length === 0) break;
				const [nextEntry, ...rest] = queuedEntries;
				if (!nextEntry) break;
				const [nextMemberId, nextSelection] = nextEntry;
				const remaining = rest.length > 0 ? Object.fromEntries(rest) : undefined;
				currentMemberId = nextMemberId;
				currentSelection = nextSelection;
				set(teamMemberModelsAtom, (states) =>
					states[teamId]?.generation !== generation
						? states
						: {
								...states,
								[teamId]: {
									...latest,
									models: applyOptimisticPendingSaves(serverModels, latest.pendingSaves),
									pendingSaves: remaining,
								},
							},
				);
			}
			refreshRequested = get(teamMemberModelsAtom)[teamId]?.refreshRequested === true;
			set(teamMemberModelsAtom, (states) =>
				states[teamId]?.generation !== generation
					? states
					: {
							...states,
							[teamId]: { models: serverModels, generation, loading: false, saving: false },
						},
			);
		}
	} catch (cause) {
		set(teamMemberModelsAtom, (states) =>
			states[teamId]?.generation !== generation
				? states
				: {
						...states,
						[teamId]: {
							models: lastConfirmedModels,
							generation,
							loading: false,
							saving: false,
							error: cause instanceof Error ? cause.message : String(cause),
						},
					},
		);
	}
	if (refreshRequested) await updateTeamMemberModels(get, set, { kind: "load", teamId });
}

export const updateTeamMemberModelsAtom = atom(null, updateTeamMemberModels);
