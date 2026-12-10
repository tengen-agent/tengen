import type { ManageableSkillInfo } from "@preload/api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	countManageableSkills,
	groupManageableSkills,
	type SkillManageCounts,
	type SkillManageGroup,
	type SkillManageScopeFilter,
} from "../lib/skill-manage-groups";

export interface SkillManageModel {
	readonly selectedProjectCwd: string | undefined;
	readonly scopeFilter: SkillManageScopeFilter;
	readonly setScopeFilter: (scope: SkillManageScopeFilter) => void;
	readonly searchQuery: string;
	readonly setSearchQuery: (value: string) => void;
	readonly skills: ManageableSkillInfo[];
	readonly groups: SkillManageGroup[];
	readonly counts: SkillManageCounts;
	readonly loading: boolean;
	readonly busyKeys: ReadonlySet<string>;
	readonly error: string | null;
	readonly refresh: () => Promise<void>;
	readonly toggleSkill: (skill: ManageableSkillInfo, nextEnabled: boolean) => Promise<void>;
	readonly resetProjectOverride: (skill: ManageableSkillInfo) => Promise<void>;
	readonly uninstallSkill: (skill: ManageableSkillInfo) => Promise<void>;
}

export function useSkillManageModel(options: {
	readonly selectedProjectCwd?: string;
	readonly initialSearchQuery?: string;
	readonly onSkillCatalogChanged?: () => Promise<void> | void;
}): SkillManageModel {
	const { i18n } = useTranslation();
	const [skills, setSkills] = useState<ManageableSkillInfo[]>([]);
	const [scopeFilter, setScopeFilter] = useState<SkillManageScopeFilter>("all");
	const [searchQuery, setSearchQuery] = useState(options.initialSearchQuery ?? "");
	const [loading, setLoading] = useState(true);
	const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
	const [error, setError] = useState<string | null>(null);
	const requestSeqRef = useRef(0);

	// 回到「全局默认」上下文时不再有项目级技能，自动把筛选从「项目」复位到「全部」。
	useEffect(() => {
		if (!options.selectedProjectCwd && scopeFilter === "project") {
			setScopeFilter("all");
		}
	}, [options.selectedProjectCwd, scopeFilter]);

	const load = useCallback(async () => {
		const seq = ++requestSeqRef.current;
		setLoading(true);
		setError(null);
		try {
			const next = await window.tengen.skills.listManageable(options.selectedProjectCwd);
			if (seq !== requestSeqRef.current) return;
			setSkills(next);
		} catch (err: unknown) {
			if (seq !== requestSeqRef.current) return;
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (seq === requestSeqRef.current) setLoading(false);
		}
	}, [options.selectedProjectCwd]);

	useEffect(() => {
		void i18n.language;
		void load();
	}, [load, i18n.language]);

	const withBusy = useCallback(async (key: string, action: () => Promise<void>) => {
		setBusyKeys((prev) => new Set(prev).add(key));
		setError(null);
		try {
			await action();
		} catch (err: unknown) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusyKeys((prev) => {
				const next = new Set(prev);
				next.delete(key);
				return next;
			});
		}
	}, []);

	const toggleSkill = useCallback(
		async (skill: ManageableSkillInfo, nextEnabled: boolean) => {
			if (!skill.canToggle) return;
			await withBusy(skill.key, async () => {
				if (options.selectedProjectCwd) {
					// 在项目视图下，拨回与全局默认一致的状态时自动清除显式覆写，保持策略干净。
					if (nextEnabled === skill.globalEnabled) {
						await window.tengen.skills.clearProjectOverride(options.selectedProjectCwd, skill.key);
					} else {
						await window.tengen.skills.setProjectOverride(options.selectedProjectCwd, skill.key, nextEnabled);
					}
				} else {
					await window.tengen.skills.setGlobalEnabled(skill.key, nextEnabled);
				}
				await load();
				await options.onSkillCatalogChanged?.();
			});
		},
		[load, options, withBusy],
	);

	const resetProjectOverride = useCallback(
		async (skill: ManageableSkillInfo) => {
			if (!options.selectedProjectCwd) return;
			await withBusy(skill.key, async () => {
				await window.tengen.skills.clearProjectOverride(options.selectedProjectCwd as string, skill.key);
				await load();
				await options.onSkillCatalogChanged?.();
			});
		},
		[load, options, withBusy],
	);

	const uninstallSkill = useCallback(
		async (skill: ManageableSkillInfo) => {
			if (!skill.canUninstall) return;
			await withBusy(skill.key, async () => {
				await window.tengen.skills.uninstall(skill.name, "skill");
				await load();
				await options.onSkillCatalogChanged?.();
			});
		},
		[load, options, withBusy],
	);

	const counts = useMemo(() => countManageableSkills(skills), [skills]);
	const groups = useMemo(
		() => groupManageableSkills(skills, { scopeFilter, keyword: searchQuery }),
		[skills, scopeFilter, searchQuery],
	);

	return {
		selectedProjectCwd: options.selectedProjectCwd,
		scopeFilter,
		setScopeFilter,
		searchQuery,
		setSearchQuery,
		skills,
		groups,
		counts,
		loading,
		busyKeys,
		error,
		refresh: load,
		toggleSkill,
		resetProjectOverride,
		uninstallSkill,
	};
}
