import type { TeamDefinition } from "@tengen/agent-team";
import { describe, expect, it } from "vitest";
import type { TeamMemberModelPreference } from "../../shared/agent-team-member-model.js";
import {
	type AvailableModelDescriptor,
	buildLeaderModelControlByParticipantId,
	resolveLeaderModelOverride,
} from "./team-member-model-policy.js";

const team: TeamDefinition = {
	id: "team-1",
	revision: 1,
	name: "Planning Team",
	description: "",
	leaderMemberId: "leader",
	members: [
		{ id: "leader", handle: "master", binding: { kind: "reference", agentProfileId: "agent-leader" } },
		{ id: "researcher", handle: "researcher", binding: { kind: "reference", agentProfileId: "agent-researcher" } },
		{ id: "auditor", handle: "auditor", binding: { kind: "reference", agentProfileId: "agent-auditor" } },
	],
	orchestrationPolicyId: "leader-delegates-v1",
	contextPolicyId: "public-results-v1",
	createdAt: 1,
	updatedAt: 1,
};

const availableModels: readonly AvailableModelDescriptor[] = [
	{
		provider: "anthropic",
		id: "sonnet",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		reasoning: true,
		reasoningLevels: ["low", "medium", "high"],
		defaultReasoningLevel: "medium",
		input: ["text", "image"],
		contextWindow: 200_000,
	},
	{
		provider: "anthropic",
		id: "opus",
		name: "Claude Opus",
		api: "anthropic-messages",
		reasoning: true,
		reasoningLevels: ["low", "medium", "high"],
		defaultReasoningLevel: "high",
		input: ["text", "image"],
		contextWindow: 200_000,
	},
	{
		provider: "openai",
		id: "fast",
		name: "Fast Plain",
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
	},
];

const preferencesByMemberId: Readonly<Record<string, TeamMemberModelPreference>> = {
	leader: {
		agentProfileId: "agent-leader",
		leaderControl: { enabled: true, allowedModelKeys: ["anthropic/sonnet"] },
	},
	researcher: {
		agentProfileId: "agent-researcher",
		modelKey: "anthropic/sonnet",
		reasoning: "low",
		leaderControl: {
			enabled: true,
			allowedModelKeys: ["anthropic/sonnet", "openai/fast", "retired/gone"],
		},
	},
	auditor: {
		agentProfileId: "agent-auditor",
		leaderControl: {
			enabled: true,
			allowedModelKeys: ["anthropic/opus", "anthropic/sonnet"],
		},
	},
};

describe("buildLeaderModelControlByParticipantId", () => {
	it("excludes the leader, filters unavailable models, and projects real reasoning levels", () => {
		const projected = buildLeaderModelControlByParticipantId({
			team,
			preferencesByMemberId,
			availableModels,
		});

		expect(projected.leader).toBeUndefined();
		expect(projected.researcher).toEqual({
			leaderControllable: true,
			allowedModels: [
				{
					modelKey: "anthropic/sonnet",
					name: "Claude Sonnet",
					reasoningLevels: ["low", "medium", "high"],
					defaultReasoningLevel: "medium",
					supportsImage: true,
					contextWindow: 200_000,
				},
				{
					modelKey: "openai/fast",
					name: "Fast Plain",
					contextWindow: 128_000,
				},
			],
		});
		expect(projected.auditor?.allowedModels.map((model) => model.modelKey)).toEqual([
			"anthropic/opus",
			"anthropic/sonnet",
		]);
	});
});

describe("resolveLeaderModelOverride", () => {
	it("returns undefined when both modelKey and reasoning are omitted", () => {
		expect(
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
			}),
		).toBeUndefined();
	});

	it("rejects reasoning without model", () => {
		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
				reasoning: "high",
			}),
		).toThrow("reasoning cannot be specified without model");
	});

	it("auto-fills the model default reasoning level or 'off' for non-reasoning models", () => {
		expect(
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
				modelKey: "anthropic/sonnet",
			}),
		).toEqual({ modelKey: "anthropic/sonnet", reasoning: "medium" });

		expect(
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
				modelKey: "openai/fast",
			}),
		).toEqual({ modelKey: "openai/fast", reasoning: "off" });
	});

	it("accepts a valid model + reasoning pair across multiple recipients that all allow it", () => {
		expect(
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher", "auditor"],
				preferencesByMemberId,
				availableModels,
				modelKey: "anthropic/sonnet",
				reasoning: "high",
			}),
		).toEqual({ modelKey: "anthropic/sonnet", reasoning: "high" });
	});

	it("enforces leader-only, non-self, whitelist, availability, and reasoning-level checks", () => {
		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "researcher",
				targetMemberIds: ["auditor"],
				preferencesByMemberId,
				availableModels,
				modelKey: "anthropic/sonnet",
			}),
		).toThrow("Only the team leader");

		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["leader"],
				preferencesByMemberId,
				availableModels,
				modelKey: "anthropic/sonnet",
			}),
		).toThrow("cannot override its own model");

		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
				modelKey: "anthropic/opus",
			}),
		).toThrow("not allowed for @researcher");

		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher", "auditor"],
				preferencesByMemberId,
				availableModels,
				modelKey: "anthropic/opus",
			}),
		).toThrow("not allowed for @researcher");

		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
				modelKey: "retired/gone",
			}),
		).toThrow("currently unavailable");

		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
				modelKey: "anthropic/sonnet",
				reasoning: "xhigh",
			}),
		).toThrow("Invalid reasoning level");

		expect(() =>
			resolveLeaderModelOverride({
				team,
				sourceMemberId: "leader",
				targetMemberIds: ["researcher"],
				preferencesByMemberId,
				availableModels,
				modelKey: "openai/fast",
				reasoning: "low",
			}),
		).toThrow("does not support reasoning levels");
	});
});
