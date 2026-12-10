import { useNavigate } from "@tanstack/react-router";
import { useNarrowScreen } from "@shared/hooks/useNarrowScreen";
import { isMac, isWindows } from "@shared/lib/platform";
import { closeSettingsModal, selectSettingsModalTab, settingsModalAtom } from "@shared/store/atoms";
import { useAtom } from "jotai";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { filterVisibleSettingsTabs, findSettingsSection, SETTINGS_TABS } from "../registry";
import type { ActiveSettingsTab, SettingsNavigationItem, SettingsPageModel } from "./types";

export function useSettingsPageModel(): SettingsPageModel {
	const { t } = useTranslation("settings");
	const navigate = useNavigate();
	const [modal, setModal] = useAtom(settingsModalAtom);
	// 弹窗宽最大 1040px；窗口窄于 900px 时自动收窄左侧分类栏为图标栏，保证内容区留白。
	const narrow = useNarrowScreen(900);
	const highlightingRef = useRef(false);

	const visibleTabRegistrations = useMemo(
		() => filterVisibleSettingsTabs(SETTINGS_TABS, { isMac, isWindows }),
		[],
	);
	const validTabKeys = useMemo(
		() => new Set<ActiveSettingsTab>(visibleTabRegistrations.map((tab) => tab.key as ActiveSettingsTab)),
		[visibleTabRegistrations],
	);
	const activeTab: ActiveSettingsTab = validTabKeys.has(modal.tab) ? modal.tab : "general";
	const sectionId = modal.section;
	const navigationNonce = modal.nav;
	const targetSection = sectionId ? findSettingsSection(sectionId) : undefined;

	// MCP 已并入能力页（ADR-0049）；旧 mcp-* section 深链关闭弹窗并重定向过去。
	useEffect(() => {
		if (targetSection?.tab === "mcp") {
			closeSettingsModal();
			void navigate({ to: "/abilities", replace: true });
		}
	}, [navigate, targetSection]);

	useEffect(() => {
		if (!targetSection || targetSection.tab === activeTab || targetSection.tab === "mcp") {
			return;
		}
		if (!validTabKeys.has(targetSection.tab as ActiveSettingsTab)) {
			return;
		}
		setModal((prev) => ({
			...prev,
			tab: targetSection.tab as ActiveSettingsTab,
		}));
	}, [activeTab, setModal, targetSection, validTabKeys]);

	useEffect(() => {
		if (!targetSection || targetSection.tab !== activeTab || highlightingRef.current) return;

		let cancelled = false;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
		let activeTarget: HTMLElement | null = null;
		let attempts = 0;

		const locateAndHighlight = (): void => {
			if (cancelled) return;
			const element = document.getElementById(targetSection.id);
			if (!element) {
				// 懒加载子页在首帧可能尚未挂载，短暂重试以保证深链定位与高亮生效。
				if (attempts < 10) {
					attempts += 1;
					retryTimer = setTimeout(locateAndHighlight, 40);
				}
				return;
			}

			highlightingRef.current = true;
			element.scrollIntoView({ behavior: "smooth", block: "center" });

			const target =
				document.querySelector<HTMLElement>(
					`[data-setting-section-highlight-target="${targetSection.id}"]`,
				) ??
				(element.closest(".mb-6") as HTMLElement | null) ??
				element;
			activeTarget = target;

			timer = setTimeout(() => {
				target.classList.add("setting-section-breathe");
			}, 350);
			cleanupTimer = setTimeout(() => {
				target.classList.remove("setting-section-breathe");
				highlightingRef.current = false;
			}, 3950);
		};

		locateAndHighlight();

		return () => {
			cancelled = true;
			if (retryTimer) clearTimeout(retryTimer);
			if (timer) clearTimeout(timer);
			if (cleanupTimer) clearTimeout(cleanupTimer);
			activeTarget?.classList.remove("setting-section-breathe");
			highlightingRef.current = false;
		};
	}, [activeTab, navigationNonce, targetSection]);

	const toNavigationItem = useCallback(
		(tab: (typeof visibleTabRegistrations)[number]): SettingsNavigationItem => {
			const label = t(tab.labelKey);
			return {
				beta: tab.beta,
				group: tab.group,
				groupLabel: t(tab.groupLabelKey),
				icon: tab.icon,
				iconTone: tab.iconTone,
				key: tab.key as ActiveSettingsTab,
				label,
				title: narrow ? label : undefined,
			};
		},
		[narrow, t],
	);

	const tabs = useMemo<readonly SettingsNavigationItem[]>(
		() => visibleTabRegistrations.map((tab) => toNavigationItem(tab)),
		[toNavigationItem, visibleTabRegistrations],
	);

	return {
		activeTab,
		betaBadgeLabel: t("betaBadge"),
		narrow,
		onSelectTab: (tab) => {
			selectSettingsModalTab(tab);
		},
		tabs,
		title: t("title"),
	};
}
