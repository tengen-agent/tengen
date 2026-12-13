import type { ShellCandidate } from "@preload/api-types/system";
import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import type { EnvironmentShellCandidateView, EnvironmentShellLabels } from "@tengen-agent/theme-ui/settings";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export interface EnvironmentShellModel {
	readonly labels: EnvironmentShellLabels;
	readonly candidates: readonly EnvironmentShellCandidateView[];
	readonly current: EnvironmentShellCandidateView | null;
	readonly loading: boolean;
	readonly saving: boolean;
	readonly error: string | null;
	readonly pickerOpen: boolean;
	readonly actions: {
		readonly openPicker: () => void;
		readonly closePicker: () => void;
		readonly refresh: () => void;
		readonly choose: (path: string | null) => Promise<void>;
	};
}

/**
 * 命令 Shell 的设置模型。
 *
 * 「当前值」不是从候选列表里挑的：用户可能填了一个不在 PATH 上的绝对路径，那时它仍要
 * 显示为当前值。所以当前值单独读，候选只负责「让你换成别的」。
 */
export function useEnvironmentShellModel(): EnvironmentShellModel {
	const { t } = useTranslation("settings");
	const [candidates, setCandidates] = useState<ShellCandidate[]>([]);
	const [shellPath, setShellPath] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [pickerOpen, setPickerOpen] = useState(false);

	const pending = useRef(false);
	const load = useCallback(async () => {
		if (pending.current) return;
		pending.current = true;
		setLoading(true);
		setError(null);
		try {
			const [nextCandidates, nextPath] = await Promise.all([
				window.tengen.runtimes.listShellCandidates(),
				window.tengen.runtimes.getShellPath(),
			]);
			setCandidates(nextCandidates);
			setShellPath(nextPath);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			pending.current = false;
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void waitForCommittedPaint({ signal: controller.signal }).then(() => {
			if (!controller.signal.aborted) void load();
		});
		return () => controller.abort();
	}, [load]);

	const choose = useCallback(async (path: string | null) => {
		if (pending.current) return;
		pending.current = true;
		setSaving(true);
		setError(null);
		try {
			await window.tengen.runtimes.setShellPath(path);
			setShellPath(path);
			setPickerOpen(false);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			pending.current = false;
			setSaving(false);
		}
	}, []);

	const current = useMemo<EnvironmentShellCandidateView | null>(() => {
		if (!shellPath) return null;
		const known = candidates.find((candidate) => candidate.path.toLowerCase() === shellPath.toLowerCase());
		// 自定义路径没被探测到（例如没进 PATH）：仍然如实显示它，只是没有版本。
		return known ?? { path: shellPath, name: shellPath, kind: "unknown" };
	}, [candidates, shellPath]);

	const labels = useMemo<EnvironmentShellLabels>(
		() => ({
			title: t("shellTitle"),
			description: t("shellDescription"),
			auto: t("shellAuto"),
			autoHint: t("shellAutoHint"),
			change: t("shellChange"),
			chooseTitle: t("shellChooseTitle"),
			chooseDescription: t("shellChooseDescription"),
			cancel: t("cancel"),
			empty: t("shellEmpty"),
			customPath: t("shellCustomPath"),
			customPathPlaceholder: t("shellCustomPathPlaceholder"),
			customPathHint: t("shellCustomPathHint"),
			save: t("shellSave"),
			posixHint: t("shellPosixHint"),
			refresh: t("shellRefresh"),
		}),
		[t],
	);

	return {
		labels,
		candidates,
		current,
		loading,
		saving,
		error,
		pickerOpen,
		actions: {
			openPicker: () => setPickerOpen(true),
			closePicker: () => setPickerOpen(false),
			refresh: () => void load(),
			choose,
		},
	};
}
