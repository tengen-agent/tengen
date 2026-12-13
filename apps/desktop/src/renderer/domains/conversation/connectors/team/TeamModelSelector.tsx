import { ModelSettingsButton } from "../../components/ModelSettingsButton";
import { useSetAtom } from "jotai";
import { useThemeComponent } from "@tengen-agent/theme-sdk";
import { ModelSelectorView } from "@tengen-agent/theme-ui/chat/ModelSelectorView";
import type { ModelSelectorMultiSelect, ModelSelectorTargets } from "@tengen-agent/theme-ui/chat";
import { cn, Switch } from "@tengen-agent/ui";
import { selectedModelAtom, modelSupportsImagesAtom } from "@shared/store/atoms";
import { persistSelectedModel } from "../../hooks/useModelSelectorModel";
import { useTeamMemberModels } from "@shared/agent-teams/useTeamMemberModels";
import { resolveReasoning } from "@shared/components/ModelSelect/resolveReasoning";
import { fallbackOptionFromKey, useModelPickerModel } from "@shared/components/ModelSelect/useModelPickerModel";
import { agentAvatarUrl } from "@shared/agent-teams/agent-avatar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	resolveTeamMemberModel,
	updateMemberFallbackModel,
	updateMemberLeaderControl,
} from "../../../../../shared/agent-team-member-model";
import type { TeamChatActions, TeamComposerViewModel } from "./teamChatModel";

const DEFAULT_TARGET = "default";

/**
 * 团队会话输入栏的模型选择器：和单智能体会话同一个 ModelSelectorView，
 * 只在左边多一栏「给谁选」——会话默认与各成员。
 * 成员的设置属于团队（所有会话生效）；会话默认只属于当前会话。
 */
export function TeamModelSelector({
	model,
	actions,
}: {
	readonly model: TeamComposerViewModel;
	readonly actions: Pick<TeamChatActions, "selectModel" | "selectReasoning">;
}): JSX.Element {
	const { t } = useTranslation(["agent-teams", "common"]);
	const ThemedModelSelectorView = useThemeComponent("chat.modelSelectorView", ModelSelectorView);
	const { state, select, reload } = useTeamMemberModels(model.teamId);
	const preferences = state?.models;
	const [open, setOpen] = useState(false);
	const [targetId, setTargetId] = useState(DEFAULT_TARGET);
	const [memberMode, setMemberMode] = useState<"pool" | "fallback">("fallback");
	const member = model.members.find((candidate) => candidate.id === targetId);
	const isLeaderMember = Boolean(member && member.id === model.leaderMemberId);
	const canLeaderControl = Boolean(member && model.leaderMemberId && !isLeaderMember);
	const pinned = member ? preferences?.[member.id] : undefined;
	const leaderControlEnabled = Boolean(canLeaderControl && pinned?.leaderControl?.enabled);
	const allowedModelKeys = useMemo(
		() => (canLeaderControl ? (pinned?.leaderControl?.allowedModelKeys ?? []) : []),
		[canLeaderControl, pinned?.leaderControl?.allowedModelKeys],
	);
	const memberBusy = !preferences || Boolean(state?.saving || state?.loading);
	const memberReady = Boolean(preferences && !state?.loading);

	const handleSelectTarget = useCallback(
		(nextTargetId: string) => {
			setTargetId(nextTargetId);
			const nextMember = model.members.find((candidate) => candidate.id === nextTargetId);
			const nextIsLeader = Boolean(nextMember && nextMember.id === model.leaderMemberId);
			const nextEnabled = Boolean(nextMember && !nextIsLeader && preferences?.[nextMember.id]?.leaderControl?.enabled);
			setMemberMode(nextEnabled ? "pool" : "fallback");
		},
		[model.leaderMemberId, model.members, preferences],
	);

	const rememberModel = useSetAtom(selectedModelAtom);
	const setSupportsImages = useSetAtom(modelSupportsImagesAtom);
	const [defaultSaving, setDefaultSaving] = useState(false);
	const [defaultError, setDefaultError] = useState<string>();
	const savingRef = useRef(false);
	const updateDefault = useCallback(async (update: () => Promise<void>) => {
		if (savingRef.current) return;
		savingRef.current = true;
		setDefaultSaving(true);
		setDefaultError(undefined);
		try {
			await update();
		} catch (cause) {
			setDefaultError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			savingRef.current = false;
			setDefaultSaving(false);
		}
	}, []);
	const selectDefault = useCallback(
		(key: string, reasoning: string | undefined) =>
			updateDefault(async () => {
				await actions.selectModel(key, reasoning);
				rememberModel(key);
				persistSelectedModel(key);
			}),
		[actions, rememberModel, updateDefault],
	);

	const picker = useModelPickerModel({
		value: member ? (pinned?.modelKey ?? null) : model.modelKey,
		onChange: (key, option) => {
			const reasoning = resolveReasoning(option)?.default;
			if (!member) {
				if (key) void selectDefault(key, reasoning);
				return;
			}
			if (memberBusy) return;
			void select(member.id, updateMemberFallbackModel(pinned, key, reasoning));
		},
		reasoning: {
			value: member ? pinned?.reasoning : model.reasoning,
			onChange: (level) => {
				if (!member) return void updateDefault(() => actions.selectReasoning(level));
				if (pinned?.modelKey && !memberBusy) {
					void select(member.id, updateMemberFallbackModel(pinned, pinned.modelKey, level));
				}
			},
		},
		emptyOption: member ? { label: t("settings.memberModelInherit") } : undefined,
	});
	const { options, globalDefaultKey } = picker;
	const optionFor = (key?: string | null) => (key ? options.find((option) => option.key === key) : undefined);
	const nameFor = (key?: string | null) =>
		optionFor(key)?.displayName ?? key ?? t("common:modelSelect.placeholder");
	const iconFor = (key?: string | null) => {
		if (!key) return undefined;
		const provider = (optionFor(key) ?? fallbackOptionFromKey(key)).provider;
		return picker.viewProps.groups.find((group) => group.provider === provider)?.icon;
	};
	const unavailable = (key?: string | null) => Boolean(key && options.length > 0 && !optionFor(key));
	const levelLabel = (level: string) => t(`common:modelSelect.reasoningLevel.${level}`, { defaultValue: level });
	const effectiveLevel = (key: string | undefined, value: string | undefined) => {
		const resolved = resolveReasoning(optionFor(key));
		return resolved ? (value ?? resolved.default) : undefined;
	};
	const describe = (key: string | undefined, level: string | undefined) =>
		[nameFor(key), level ? levelLabel(level) : undefined].filter(Boolean).join(" · ");

	const catalogOption = optionFor(model.modelKey);
	useEffect(() => {
		if (options.length > 0) setSupportsImages(catalogOption?.supportsImage ?? false);
	}, [options.length, catalogOption, setSupportsImages]);

	const initializedRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (model.modelKey || !globalDefaultKey) return;
		const identity = `${model.teamId}:${model.activeSessionId ?? "new"}:${globalDefaultKey}`;
		if (initializedRef.current === identity) return;
		initializedRef.current = identity;
		const option = options.find((candidate) => candidate.key === globalDefaultKey);
		void selectDefault(globalDefaultKey, resolveReasoning(option)?.default);
	}, [globalDefaultKey, model.activeSessionId, model.modelKey, model.teamId, options, selectDefault]);

	const defaultLevel = effectiveLevel(model.modelKey ?? undefined, model.reasoning);
	const followingCount = model.members.filter((candidate) => !preferences?.[candidate.id]?.modelKey).length;
	const effectiveKeys = new Set(
		model.members.map(
			(candidate) =>
				resolveTeamMemberModel({
					preference: preferences?.[candidate.id],
					agentProfileId: preferences?.[candidate.id]?.agentProfileId,
					sessionModelKey: model.modelKey ?? undefined,
					sessionReasoning: model.reasoning,
				}).modelKey,
		),
	);
	const sharedKey =
		effectiveKeys.size === 0 ? model.modelKey : effectiveKeys.size === 1 ? [...effectiveKeys][0] : undefined;
	const customized = model.members.some((candidate) => {
		const preference = preferences?.[candidate.id];
		if (!preference) return false;
		if (preference.modelKey) return true;
		return candidate.id !== model.leaderMemberId && preference.leaderControl?.enabled === true;
	});
	const trigger = !preferences
		? { label: t("common:modelSelect.placeholder") }
		: customized
			? { label: t("models.configured"), icon: iconFor(sharedKey) }
			: {
					label: nameFor(model.modelKey),
					icon: iconFor(model.modelKey),
					reasoningLabel: defaultLevel ? levelLabel(defaultLevel) : undefined,
				};

	const targets: ModelSelectorTargets = {
		label: t("models.title"),
		activeId: member ? member.id : DEFAULT_TARGET,
		onSelect: handleSelectTarget,
		sections: [
			{
				id: DEFAULT_TARGET,
				items: [
					{
						id: DEFAULT_TARGET,
						label: t("models.default"),
						detail: describe(model.modelKey ?? undefined, defaultLevel),
						icon: iconFor(model.modelKey),
						warning: unavailable(model.modelKey),
					},
				],
			},
			{
				id: "members",
				label: t("models.members"),
				items: model.members.map((candidate) => {
					const preference = preferences?.[candidate.id];
					const isCandidateLeader = candidate.id === model.leaderMemberId;
					const candidateLeaderControlled = !isCandidateLeader && preference?.leaderControl?.enabled === true;
					const candidateAllowed = candidateLeaderControlled ? (preference?.leaderControl?.allowedModelKeys ?? []) : [];
					const candidateUnavailableAllowed = candidateAllowed.filter((key) => unavailable(key));
					const fallbackLabel = preference?.modelKey
						? describe(preference.modelKey, effectiveLevel(preference.modelKey, preference.reasoning))
						: undefined;
					const detail = candidateLeaderControlled
						? candidateAllowed.length === 0
							? t("models.leaderControlledEmptySummary")
							: fallbackLabel
								? t("models.leaderControlledWithFallback", {
										fallback: fallbackLabel,
										count: candidateAllowed.length,
									})
								: t("models.leaderControlledSummary", { count: candidateAllowed.length })
						: (fallbackLabel ?? t("settings.memberModelInherit"));
					return {
						id: candidate.id,
						label: candidate.name || `@${candidate.handle}`,
						avatar: agentAvatarUrl(candidate),
						detail,
						warning: unavailable(preference?.modelKey) || candidateUnavailableAllowed.length > 0,
						disabled: !preferences,
					};
				}),
			},
		],
	};

	const unavailableAllowedKeys = useMemo(
		() => (leaderControlEnabled && options.length > 0 ? allowedModelKeys.filter((key) => !optionFor(key)) : []),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[allowedModelKeys, leaderControlEnabled, options],
	);
	const toggleAllowedModel = useCallback(
		(key: string) => {
			if (!member || !memberReady) return;
			const nextKeys = allowedModelKeys.includes(key)
				? allowedModelKeys.filter((candidate) => candidate !== key)
				: [...allowedModelKeys, key];
			void select(
				member.id,
				updateMemberLeaderControl(pinned, {
					enabled: true,
					allowedModelKeys: nextKeys,
				}),
			);
		},
		[allowedModelKeys, member, memberReady, pinned, select],
	);
	const inPoolMode = leaderControlEnabled && memberMode === "pool";
	const multiSelect = useMemo<ModelSelectorMultiSelect | undefined>(
		() =>
			inPoolMode
				? {
						selectedKeys: new Set(allowedModelKeys),
						onToggle: toggleAllowedModel,
						unavailableItems: unavailableAllowedKeys.map((key) => ({
							key,
							label: key,
							removeLabel: t("settings.leaderControlRemoveModel", { model: key }),
							onRemove: () => toggleAllowedModel(key),
						})),
						emptyHint: t("settings.leaderControlEmpty"),
					}
				: undefined,
		[allowedModelKeys, inPoolMode, t, toggleAllowedModel, unavailableAllowedKeys],
	);

	const panelHeader = canLeaderControl && member ? (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-center justify-between gap-2">
				<span className="text-[11px] font-medium text-foreground">{t("settings.leaderControlLabel")}</span>
				<Switch
					size="sm"
					checked={leaderControlEnabled}
					disabled={!memberReady}
					aria-label={t("settings.leaderControlLabel")}
					onCheckedChange={(checked) => {
						const seededKeys =
							checked && allowedModelKeys.length === 0 && pinned?.modelKey ? [pinned.modelKey] : allowedModelKeys;
						void select(
							member.id,
							updateMemberLeaderControl(pinned, {
								enabled: checked,
								allowedModelKeys: seededKeys,
							}),
						);
						setMemberMode(checked ? "pool" : "fallback");
					}}
				/>
			</div>
			{leaderControlEnabled && (
				<div
					role="tablist"
					aria-label={t("settings.leaderControlLabel")}
					className="flex items-center gap-0.5 rounded-lg bg-muted/50 p-0.5"
				>
					<button
						type="button"
						role="tab"
						aria-selected={memberMode === "pool"}
						onClick={() => setMemberMode("pool")}
						className={cn(
							"min-w-0 flex-1 truncate rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
							memberMode === "pool"
								? "bg-accent text-foreground ring-1 ring-inset ring-border/50"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{t("models.leaderControlTabPool", { count: allowedModelKeys.length })}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={memberMode === "fallback"}
						onClick={() => setMemberMode("fallback")}
						className={cn(
							"min-w-0 flex-1 truncate rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
							memberMode === "fallback"
								? "bg-accent text-foreground ring-1 ring-inset ring-border/50"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{t("models.leaderControlTabFallback")}
					</button>
				</div>
			)}
		</div>
	) : undefined;

	const activeKey = member ? pinned?.modelKey : model.modelKey;
	const error = state?.error
		? t("models.loadOrSaveError", { error: state.error })
		: (defaultError ??
			(inPoolMode && unavailableAllowedKeys.length > 0
				? t("models.leaderControlUnavailableWarning", { count: unavailableAllowedKeys.length })
				: unavailable(activeKey)
					? t("models.unavailable", { model: nameFor(activeKey) })
					: undefined));
	const status = error
		? undefined
		: state?.loading
			? t("models.loading")
			: state?.saving || defaultSaving
				? t("models.saving")
				: member
					? leaderControlEnabled
						? t("settings.leaderControlHint")
						: t("models.memberScopeHint")
					: t("models.defaultHint", { count: followingCount });

	const handleOpenChange = (next: boolean) => {
				setOpen(next);
				if (!next) {
					setTargetId(DEFAULT_TARGET);
					setMemberMode("fallback");
				}
				picker.viewProps.onOpenChange?.(next);
			};
	return (
		<ThemedModelSelectorView
			{...picker.viewProps}
			// 跟随默认的成员没有自己的模型：第二栏落在默认模型的供应商上，方便改成单独指定。
			selectedOption={
				picker.viewProps.selectedOption ?? (member && model.modelKey ? (optionFor(model.modelKey) ?? null) : null)
			}
			open={open}
			onOpenChange={handleOpenChange}
			keepOpenOnSelect
			targets={targets}
			trigger={trigger}
			panelHeader={panelHeader}
			multiSelect={multiSelect}
			footerStart={
				error ? (
					<span role="alert" title={error} className="truncate text-[11px] text-destructive">
						{error}
					</span>
				) : (
					<span role="status" title={status} className="truncate text-[11px] text-muted-foreground">
						{status}
					</span>
				)
			}
			footerEnd={
				<span className="flex items-center gap-1">
				{state?.error ? (
					<button
						type="button"
						onClick={() => void reload()}
						className="rounded-md px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-muted"
					>
						{t("models.retry")}
					</button>
				) : null}
				<ModelSettingsButton onClose={() => handleOpenChange(false)} />
				</span>
			}
		/>
	);
}
