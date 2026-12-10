import type {
	TeamDefinition,
	TeamMemberModelControlDescriptor,
	TeamSelectableModelDescriptor,
	TeamWorkItemModelOverride,
} from "@tengen/agent-team";
import type { Api, Model } from "@tengen/ai";
import { getModelReasoningInfo } from "@tengen/ai/reasoning-presets";
import { hasActiveLeaderModelControl, type TeamMemberModelPreference } from "../../shared/agent-team-member-model.js";

export type AvailableModelDescriptor = Pick<
	Model<Api>,
	| "provider"
	| "id"
	| "name"
	| "api"
	| "reasoning"
	| "reasoningLevels"
	| "defaultReasoningLevel"
	| "input"
	| "contextWindow"
>;

export function availableModelKey(model: Pick<AvailableModelDescriptor, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export function sameTeamWorkItemModelOverride(
	left: TeamWorkItemModelOverride | undefined,
	right: TeamWorkItemModelOverride | undefined,
): boolean {
	return left?.modelKey === right?.modelKey && left?.reasoning === right?.reasoning;
}

/**
 * 为团队中的非主控成员投影主控实时可选的模型列表：
 * 将成员白名单与当前可用模型目录求交集，并附带各模型真实的推理档位定义。
 */
export function buildLeaderModelControlByParticipantId(input: {
	readonly team: TeamDefinition;
	readonly preferencesByMemberId: Readonly<Record<string, TeamMemberModelPreference>>;
	readonly availableModels: readonly AvailableModelDescriptor[];
}): Readonly<Record<string, TeamMemberModelControlDescriptor>> {
	const availableByKey = new Map(input.availableModels.map((model) => [availableModelKey(model), model]));
	const result: Record<string, TeamMemberModelControlDescriptor> = {};
	for (const member of input.team.members) {
		if (member.id === input.team.leaderMemberId) continue;
		const preference = input.preferencesByMemberId[member.id];
		if (!hasActiveLeaderModelControl(preference, member.binding.agentProfileId)) continue;
		const allowedKeys = preference?.leaderControl?.allowedModelKeys ?? [];
		const allowedModels: TeamSelectableModelDescriptor[] = [];
		for (const key of allowedKeys) {
			const model = availableByKey.get(key);
			if (!model) continue;
			const reasoning = getModelReasoningInfo(model);
			allowedModels.push({
				modelKey: key,
				name: model.name || model.id,
				...(reasoning.supported && reasoning.levels.length > 0
					? {
							reasoningLevels: [...reasoning.levels],
							...(reasoning.defaultLevel ? { defaultReasoningLevel: reasoning.defaultLevel } : {}),
						}
					: {}),
				...(model.input.includes("image") ? { supportsImage: true } : {}),
				...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
			});
		}
		if (allowedModels.length > 0) {
			result[member.id] = { leaderControllable: true, allowedModels };
		}
	}
	return result;
}

/**
 * 校验并解析主控传入的任务/提问级模型覆盖。
 *
 * 规则：
 * 1. 不允许只传 reasoning 不传 model；
 * 2. 只有团队主控可为非主控成员指定模型；
 * 3. 所有目标成员均须开启「可由主控控制」且白名单包含该模型，且模型当前可用；
 * 4. 传入 reasoning 时必须落在目标模型支持的档位中；未传 reasoning 时显式补齐目标模型的默认档（非推理模型为 "off"），
 *    避免成员运行时沿用上一轮其他模型的旧 thinkingLevel。
 */
export function resolveLeaderModelOverride(input: {
	readonly team: TeamDefinition;
	readonly sourceMemberId: string;
	readonly targetMemberIds: readonly string[];
	readonly preferencesByMemberId: Readonly<Record<string, TeamMemberModelPreference>>;
	readonly availableModels: readonly AvailableModelDescriptor[];
	readonly modelKey?: string;
	readonly reasoning?: string;
}): TeamWorkItemModelOverride | undefined {
	const rawModelKey = input.modelKey?.trim();
	const rawReasoning = input.reasoning?.trim();
	if (!rawModelKey && !rawReasoning) return undefined;
	if (!rawModelKey && rawReasoning) {
		throw new Error("reasoning cannot be specified without model");
	}
	const modelKey = rawModelKey!;
	if (input.sourceMemberId !== input.team.leaderMemberId) {
		throw new Error("Only the team leader can override a member's model");
	}
	if (input.targetMemberIds.length === 0) {
		throw new Error("At least one target member is required for model override");
	}
	const availableByKey = new Map(input.availableModels.map((model) => [availableModelKey(model), model]));
	const model = availableByKey.get(modelKey);
	for (const targetMemberId of input.targetMemberIds) {
		const member = input.team.members.find((candidate) => candidate.id === targetMemberId);
		if (!member) throw new Error(`Unknown team member: ${targetMemberId}`);
		if (member.id === input.team.leaderMemberId) {
			throw new Error("The team leader cannot override its own model");
		}
		const preference = input.preferencesByMemberId[member.id];
		if (!hasActiveLeaderModelControl(preference, member.binding.agentProfileId)) {
			throw new Error(`Member @${member.handle} does not allow leader model control`);
		}
		const allowedKeys = preference?.leaderControl?.allowedModelKeys ?? [];
		if (!allowedKeys.includes(modelKey)) {
			const availableAllowed = allowedKeys.filter((key) => availableByKey.has(key));
			const hint =
				availableAllowed.length > 0
					? ` Allowed available models: ${availableAllowed.join(", ")}`
					: " No allowed models are currently available.";
			throw new Error(`Model "${modelKey}" is not allowed for @${member.handle}.${hint}`);
		}
	}
	if (!model) {
		throw new Error(`Model "${modelKey}" is currently unavailable`);
	}
	const reasoningInfo = getModelReasoningInfo(model);
	if (rawReasoning !== undefined) {
		if (!reasoningInfo.supported || reasoningInfo.levels.length === 0) {
			throw new Error(`Model "${modelKey}" does not support reasoning levels`);
		}
		if (!reasoningInfo.levels.includes(rawReasoning)) {
			throw new Error(
				`Invalid reasoning level "${rawReasoning}" for model "${modelKey}". Supported levels: ${reasoningInfo.levels.join(", ")}`,
			);
		}
		return { modelKey, reasoning: rawReasoning };
	}
	return {
		modelKey,
		reasoning: reasoningInfo.supported && reasoningInfo.defaultLevel ? reasoningInfo.defaultLevel : "off",
	};
}
