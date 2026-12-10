import type { ManageableSkillInfo } from "@preload/api";
import {
	defaultConversationCwdAtom,
	getProjectDisplayName,
	pageHeaderTitleHiddenAtom,
	projectsAtom,
} from "@shared/store/atoms";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { isSshProjectUri } from "@tengen/ssh-transport/project-uri";
import { useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAbilitiesModel } from "../hooks/useAbilitiesModel";
import { useProjectMcpModel } from "../hooks/useProjectMcpModel";
import { useSkillManageModel } from "../hooks/useSkillManageModel";
import type { McpAbility, PluginAbility } from "../types";
import { McpSetupPrompt } from "./McpSetupPrompt";
import { PluginPermissionPrompt } from "./PluginPermissionPrompt";
import { AbilityDetailSheet } from "./detail/AbilityDetailSheet";
import { type AbilitiesManageTab, AbilitiesManageView } from "./manage/AbilitiesManageView";
import type { ProjectScopeOption } from "./manage/ProjectScopeSelector";

interface ManageSearchParams {
	tab?: AbilitiesManageTab;
	project?: string;
	q?: string;
	detail?: string;
}

export function AbilitiesManagePage(): JSX.Element {
	const search = useSearch({ strict: false }) as ManageSearchParams;
	const tab: AbilitiesManageTab = search.tab ?? "skills";
	const selectedProjectCwd = search.project;
	const detail = search.detail;

	const navigate = useNavigate();
	const setHeaderTitleHidden = useSetAtom(pageHeaderTitleHiddenAtom);
	const projects = useAtomValue(projectsAtom);
	const defaultConversationCwd = useAtomValue(defaultConversationCwdAtom);

	const model = useAbilitiesModel({ initialScope: "discover" });
	const skillModel = useSkillManageModel({
		selectedProjectCwd,
		initialSearchQuery: search.q,
		onSkillCatalogChanged: model.refreshLocalInstallState,
	});
	const projectMcp = useProjectMcpModel(selectedProjectCwd);

	useEffect(() => {
		setHeaderTitleHidden(true);
		return () => setHeaderTitleHidden(false);
	}, [setHeaderTitleHidden]);

	const projectOptions = useMemo<ProjectScopeOption[]>(() => {
		const seen = new Set<string>();
		const list: ProjectScopeOption[] = [];
		for (const project of projects) {
			if (!project.cwd || seen.has(project.cwd)) continue;
			seen.add(project.cwd);
			list.push({
				cwd: project.cwd,
				label: project.name?.trim() || getProjectDisplayName(project.cwd, defaultConversationCwd),
				isDefault: project.isDefault,
				isRemote: isSshProjectUri(project.cwd),
			});
		}
		return list;
	}, [defaultConversationCwd, projects]);

	const installedPlugins = useMemo(
		() => model.allItems.filter((item): item is PluginAbility => item.type === "plugin" && item.installed),
		[model.allItems],
	);

	const installedMcps = useMemo(
		() => model.allItems.filter((item): item is McpAbility => item.type === "mcp" && item.installed),
		[model.allItems],
	);

	const updateSearch = useCallback(
		(patch: Partial<ManageSearchParams>, replace = true) => {
			const next: ManageSearchParams = {
				tab: patch.tab ?? tab,
				...(patch.project !== undefined
					? patch.project
						? { project: patch.project }
						: {}
					: selectedProjectCwd
						? { project: selectedProjectCwd }
						: {}),
				...(patch.detail !== undefined ? (patch.detail ? { detail: patch.detail } : {}) : detail ? { detail } : {}),
			};
			void navigate({ to: "/abilities/manage", search: next, replace });
		},
		[detail, navigate, selectedProjectCwd, tab],
	);

	const closeDetail = useCallback(() => {
		updateSearch({ detail: "" }, true);
	}, [updateSearch]);

	const handleOpenSkillDetail = useCallback(
		(skill: ManageableSkillInfo) => {
			const matched = model.allItems.find((item) => item.type === "skill" && item.slug === skill.name);
			if (matched) {
				updateSearch({ detail: matched.id }, false);
			}
		},
		[model.allItems, updateSearch],
	);

	const handleRefreshAll = useCallback(() => {
		model.refresh();
		void skillModel.refresh();
		void projectMcp.refresh();
	}, [model, projectMcp, skillModel]);

	const [detailMounted, setDetailMounted] = useState(detail !== undefined);
	useEffect(() => {
		if (detail !== undefined) setDetailMounted(true);
	}, [detail]);
	const shouldRenderDetail = detailMounted || detail !== undefined;

	return (
		<>
			<AbilitiesManageView
				tab={tab}
				onTabChange={(nextTab) => updateSearch({ tab: nextTab }, true)}
				model={model}
				skillModel={skillModel}
				projectMcp={projectMcp}
				installedPlugins={installedPlugins}
				installedMcps={installedMcps}
				projects={projectOptions}
				selectedProjectCwd={selectedProjectCwd}
				onSelectProject={(cwd) => updateSearch({ project: cwd ?? "" }, true)}
				onBackToHome={() => void navigate({ to: "/abilities" })}
				onRefreshAll={handleRefreshAll}
				onOpenAbilityDetail={(id) => updateSearch({ detail: id }, false)}
				onOpenSkillDetail={handleOpenSkillDetail}
			/>
			{shouldRenderDetail ? (
				<AbilityDetailSheet
					detailId={detail ?? null}
					model={model}
					onClose={closeDetail}
					onExited={() => {
						if (detail === undefined) setDetailMounted(false);
					}}
				/>
			) : null}
			<PluginPermissionPrompt model={model} />
			<McpSetupPrompt model={model} />
		</>
	);
}
