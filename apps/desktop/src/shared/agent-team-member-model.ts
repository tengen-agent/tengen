export interface TeamMemberLeaderModelControl {
	readonly enabled: boolean;
	/** 允许主控按任务动态选用的模型 key 列表（`provider/modelId`），去重保序。 */
	readonly allowedModelKeys: readonly string[];
}

export interface TeamMemberModelSelection {
	/** 缺省表示跟随会话默认；开启主控控制时兼作未指定模型时的回退模型。 */
	readonly modelKey?: string;
	readonly reasoning?: string;
	/** 仅对非主控成员生效；主控可在勾选的模型池内按任务动态选模与调节思考强度。 */
	readonly leaderControl?: TeamMemberLeaderModelControl;
}

export interface TeamMemberModelPreference extends TeamMemberModelSelection {
	readonly agentProfileId: string;
}

export interface TeamTaskModelOverride {
	readonly modelKey: string;
	readonly reasoning?: string;
}

export function normalizeAllowedModelKeys(keys: readonly string[]): string[] {
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const raw of keys) {
		const trimmed = raw.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		unique.push(trimmed);
	}
	return unique;
}

export function isEmptyTeamMemberModelSelection(selection: TeamMemberModelSelection | null | undefined): boolean {
	if (!selection) return true;
	const hasFallbackModel = Boolean(selection.modelKey);
	const hasLeaderControl =
		selection.leaderControl?.enabled === true || (selection.leaderControl?.allowedModelKeys.length ?? 0) > 0;
	return !hasFallbackModel && !hasLeaderControl;
}

export function normalizeTeamMemberModelSelection(
	selection: TeamMemberModelSelection | null | undefined,
): TeamMemberModelSelection | null {
	if (!selection) return null;
	const modelKey = selection.modelKey?.trim() || undefined;
	const reasoning = modelKey ? selection.reasoning?.trim() || undefined : undefined;
	const allowedModelKeys = selection.leaderControl
		? normalizeAllowedModelKeys(selection.leaderControl.allowedModelKeys)
		: [];
	const leaderControl =
		selection.leaderControl && (selection.leaderControl.enabled || allowedModelKeys.length > 0)
			? { enabled: selection.leaderControl.enabled, allowedModelKeys }
			: undefined;
	const normalized: TeamMemberModelSelection = {
		...(modelKey ? { modelKey } : {}),
		...(reasoning ? { reasoning } : {}),
		...(leaderControl ? { leaderControl } : {}),
	};
	return isEmptyTeamMemberModelSelection(normalized) ? null : normalized;
}

/** 更新成员基础/回退模型，保留既有的主控控制配置。 */
export function updateMemberFallbackModel(
	current: TeamMemberModelSelection | undefined,
	modelKey: string | null,
	reasoning?: string,
): TeamMemberModelSelection | null {
	return normalizeTeamMemberModelSelection({
		...(modelKey ? { modelKey, ...(reasoning ? { reasoning } : {}) } : {}),
		...(current?.leaderControl ? { leaderControl: current.leaderControl } : {}),
	});
}

/** 更新成员主控控制配置，保留既有的基础/回退模型。 */
export function updateMemberLeaderControl(
	current: TeamMemberModelSelection | undefined,
	leaderControl: TeamMemberLeaderModelControl | undefined,
): TeamMemberModelSelection | null {
	return normalizeTeamMemberModelSelection({
		...(current?.modelKey ? { modelKey: current.modelKey } : {}),
		...(current?.modelKey && current.reasoning ? { reasoning: current.reasoning } : {}),
		...(leaderControl ? { leaderControl } : {}),
	});
}

export function hasActiveLeaderModelControl(
	preference: TeamMemberModelPreference | undefined,
	agentProfileId: string | undefined,
): boolean {
	return (
		preference !== undefined &&
		agentProfileId !== undefined &&
		preference.agentProfileId === agentProfileId &&
		preference.leaderControl?.enabled === true &&
		preference.leaderControl.allowedModelKeys.length > 0
	);
}

export function resolveTeamMemberModel(input: {
	readonly taskModelOverride?: TeamTaskModelOverride;
	readonly modelKey?: string;
	readonly reasoning?: string;
	readonly sessionModelKey?: string;
	readonly sessionReasoning?: string;
	readonly agentProfileId?: string;
	readonly preference?: TeamMemberModelPreference;
}): { readonly modelKey?: string; readonly reasoning?: string } {
	if (input.taskModelOverride) {
		return {
			modelKey: input.taskModelOverride.modelKey,
			reasoning: input.taskModelOverride.reasoning,
		};
	}
	const pinned =
		input.preference?.agentProfileId === input.agentProfileId && input.preference?.modelKey
			? input.preference
			: undefined;
	if (pinned) return { modelKey: pinned.modelKey, reasoning: pinned.reasoning };
	const modelKey = input.modelKey ?? input.sessionModelKey;
	const reasoning = input.reasoning ?? (input.modelKey === undefined ? input.sessionReasoning : undefined);
	return { modelKey, reasoning };
}
