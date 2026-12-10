import { confirmDialogAtom } from "@shared/store/atoms";
import { useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SETTINGS_SECTION } from "../registry";
import { recordSettingsUsage } from "./recordSettingsUsage";

type RuntimesStatus = Awaited<ReturnType<typeof window.tengen.runtimes.getStatus>>;
export type EnvironmentRuntimeStatus = RuntimesStatus["node"];
export type EnvironmentRuntimeKind = "node" | "python";
export type EnvironmentRuntimeOperation = "install" | "uninstall";

/** Git 官方下载页；macOS 与 Linux 之外的平台也从这里挑安装包。 */
export const GIT_DOWNLOAD_URL = "https://git-scm.com/downloads";

const RUNTIME_KINDS: readonly EnvironmentRuntimeKind[] = ["node", "python"];
const RUNTIME_NAMES: Record<EnvironmentRuntimeKind, string> = { node: "Node.js", python: "Python" };

export interface EnvironmentRuntimeNotice {
	tone: "success" | "info";
	text: string;
}

/** 单张运行时卡片的展示数据；文案与可用操作都在 model 里算好，卡片只负责渲染。 */
export interface EnvironmentRuntimeCardModel {
	kind: EnvironmentRuntimeKind;
	name: string;
	description: string;
	/** 是否有可用的解释器（本机兼容版或 Tengen 私有版）。 */
	ready: boolean;
	stateText: string;
	details: readonly { label: string; value: string }[];
	hint: string | null;
	notice: EnvironmentRuntimeNotice | null;
	/** 本卡正在进行的操作。 */
	operation: EnvironmentRuntimeOperation | null;
	cancelling: boolean;
	/** 本卡有操作在跑或正在重新检测时，禁用本卡的操作按钮。 */
	disabled: boolean;
	/** 当前平台有清单条目时才提供安装（无私有版）或修复（已有私有版）。 */
	primaryAction: "install" | "repair" | null;
	canUninstall: boolean;
}

export interface EnvironmentSettingsModel {
	actions: {
		cancelInstall: (kind: EnvironmentRuntimeKind) => Promise<void>;
		copyGitCommand: (command: string) => Promise<void>;
		install: (kind: EnvironmentRuntimeKind) => Promise<void>;
		installGit: () => Promise<void>;
		openGitDownload: () => void;
		redetect: () => Promise<void>;
		/** 弹出确认框；用户确认后才真正卸载私有版。 */
		requestUninstall: (kind: EnvironmentRuntimeKind) => void;
	};
	/** 运行时安装/卸载进行中时不允许重新检测，避免检测结果与安装结果交错覆盖。 */
	canRedetect: boolean;
	detecting: boolean;
	error: string | null;
	git: {
		busy: "detect" | "install" | null;
		commandCopied: boolean;
		/** macOS 已调起系统安装窗口，提示用户装好后重新检测。 */
		installerLaunched: boolean;
	};
	labels: {
		description: string;
		git: {
			copied: string;
			copy: string;
			description: string;
			detecting: string;
			download: string;
			installManaged: string;
			installXcode: string;
			installing: string;
			managedHint: string;
			managedSuffix: string;
			manualHint: string;
			missing: string;
			packageManagerFallback: string;
			packageManagerHint: string;
			ready: string;
			redetect: string;
			xcodeHint: string;
			xcodeLaunched: string;
		};
		loading: string;
		runtime: {
			cancel: string;
			cancelling: string;
			detecting: string;
			install: string;
			installing: string;
			redetect: string;
			repair: string;
			uninstall: string;
			uninstalling: string;
		};
		sections: {
			runtime: string;
			tools: string;
		};
		title: string;
	};
	runtimes: readonly EnvironmentRuntimeCardModel[] | null;
	status: RuntimesStatus | null;
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** 返回替换（value 为 null 时移除）kind 对应条目后的新记录。 */
function withEntry<V>(
	record: Partial<Record<EnvironmentRuntimeKind, V>>,
	kind: EnvironmentRuntimeKind,
	value: V | null,
): Partial<Record<EnvironmentRuntimeKind, V>> {
	const next: Partial<Record<EnvironmentRuntimeKind, V>> = {};
	for (const key of RUNTIME_KINDS) {
		const entry = key === kind ? value : record[key];
		if (entry !== null && entry !== undefined) next[key] = entry;
	}
	return next;
}

export function useEnvironmentSettingsModel(): EnvironmentSettingsModel {
	const { t } = useTranslation("settings");
	const setConfirmDialog = useSetAtom(confirmDialogAtom);
	const [status, setStatus] = useState<RuntimesStatus | null>(null);
	const [operations, setOperations] = useState<Partial<Record<EnvironmentRuntimeKind, EnvironmentRuntimeOperation>>>(
		{},
	);
	const [cancelling, setCancelling] = useState<Partial<Record<EnvironmentRuntimeKind, true>>>({});
	const [notices, setNotices] = useState<Partial<Record<EnvironmentRuntimeKind, EnvironmentRuntimeNotice>>>({});
	const [detecting, setDetecting] = useState(false);
	const [gitInstalling, setGitInstalling] = useState(false);
	const [installerLaunched, setInstallerLaunched] = useState(false);
	const [commandCopied, setCommandCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// 用户点了取消的安装：安装 Promise 随后以失败结束时按「已取消」反馈，而不是报错。
	const cancelRequested = useRef(new Set<EnvironmentRuntimeKind>());

	const setOperation = useCallback((kind: EnvironmentRuntimeKind, op: EnvironmentRuntimeOperation | null) => {
		setOperations((prev) => withEntry(prev, kind, op));
	}, []);
	const setNotice = useCallback((kind: EnvironmentRuntimeKind, notice: EnvironmentRuntimeNotice | null) => {
		setNotices((prev) => withEntry(prev, kind, notice));
	}, []);

	const refresh = useCallback(async () => {
		try {
			setStatus(await window.tengen.runtimes.getStatus());
		} catch (err) {
			setError(messageOf(err));
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const install = useCallback(
		async (kind: EnvironmentRuntimeKind) => {
			const repairing = Boolean(status?.[kind].managedVersion);
			cancelRequested.current.delete(kind);
			setOperation(kind, "install");
			setNotice(kind, null);
			setError(null);
			try {
				const result = await window.tengen.runtimes.reinstall(kind);
				await refresh();
				setNotice(kind, {
					tone: "success",
					text: t("environmentRuntime.installed", {
						name: RUNTIME_NAMES[kind],
						version: result.managedVersion ?? result.recommendedVersion,
					}),
				});
				recordSettingsUsage({
					tab: "environment",
					action: repairing ? "reinstalled" : "added",
					target: "runtime",
					value: kind,
				});
			} catch (err) {
				if (cancelRequested.current.has(kind)) {
					setNotice(kind, { tone: "info", text: t("environmentRuntime.cancelled") });
					await refresh();
				} else {
					setError(messageOf(err));
				}
			} finally {
				cancelRequested.current.delete(kind);
				setCancelling((prev) => withEntry(prev, kind, null));
				setOperation(kind, null);
			}
		},
		[refresh, setNotice, setOperation, status, t],
	);

	const cancelInstall = useCallback(async (kind: EnvironmentRuntimeKind) => {
		cancelRequested.current.add(kind);
		setCancelling((prev) => withEntry(prev, kind, true));
		try {
			await window.tengen.runtimes.cancelInstall(kind);
		} catch (err) {
			cancelRequested.current.delete(kind);
			setCancelling((prev) => withEntry(prev, kind, null));
			setError(messageOf(err));
		}
	}, []);

	const uninstall = useCallback(
		async (kind: EnvironmentRuntimeKind) => {
			setOperation(kind, "uninstall");
			setNotice(kind, null);
			setError(null);
			try {
				await window.tengen.runtimes.uninstall(kind);
				await refresh();
				setNotice(kind, {
					tone: "success",
					text: t("environmentRuntime.uninstalled", { name: RUNTIME_NAMES[kind] }),
				});
				recordSettingsUsage({ tab: "environment", action: "deleted", target: "runtime", value: kind });
			} catch (err) {
				setError(messageOf(err));
			} finally {
				setOperation(kind, null);
			}
		},
		[refresh, setNotice, setOperation, t],
	);

	const requestUninstall = useCallback(
		(kind: EnvironmentRuntimeKind) => {
			const version = status?.[kind].managedVersion;
			if (!version) return;
			const name = RUNTIME_NAMES[kind];
			setConfirmDialog({
				title: t("environmentRuntime.uninstallTitle", { name }),
				message: t("environmentRuntime.uninstallMessage", { name, version }),
				confirmLabel: t("environmentRuntime.uninstallConfirm"),
				variant: "danger",
				onConfirm: () => void uninstall(kind),
			});
		},
		[setConfirmDialog, status, t, uninstall],
	);

	const installGit = useCallback(async () => {
		const guide = status?.git.install.kind;
		setGitInstalling(true);
		setError(null);
		try {
			const git = await window.tengen.runtimes.installGit();
			setStatus((prev) => (prev ? { ...prev, git } : prev));
			if (guide === "xcode-clt") setInstallerLaunched(true);
			recordSettingsUsage({ tab: "environment", action: "added", target: "git", value: guide ?? "unknown" });
		} catch (err) {
			setError(messageOf(err));
		} finally {
			setGitInstalling(false);
		}
	}, [status]);

	const redetect = useCallback(async () => {
		setDetecting(true);
		setError(null);
		try {
			setStatus(await window.tengen.runtimes.redetect());
		} catch (err) {
			setError(messageOf(err));
		} finally {
			setDetecting(false);
		}
	}, []);

	const copyGitCommand = useCallback(async (command: string) => {
		try {
			await navigator.clipboard.writeText(command);
			setCommandCopied(true);
		} catch (err) {
			setError(messageOf(err));
		}
	}, []);

	const openGitDownload = useCallback(() => {
		void window.tengen.shell.openExternal(GIT_DOWNLOAD_URL).catch((err: unknown) => setError(messageOf(err)));
	}, []);

	const labels = useMemo<EnvironmentSettingsModel["labels"]>(
		() => ({
			description: t("environmentDescription"),
			git: {
				copied: t("environmentGit.copied"),
				copy: t("environmentGit.copy"),
				description: t("environmentGit.description"),
				detecting: t("environmentGit.detecting"),
				download: t("environmentGit.download"),
				installManaged: t("environmentGit.installManaged"),
				installXcode: t("environmentGit.installXcode"),
				installing: t("environmentGit.installing"),
				managedHint: t("environmentGit.managedHint"),
				managedSuffix: t("environmentGit.managedSuffix"),
				manualHint: t("environmentGit.manualHint"),
				missing: t("environmentGit.missing"),
				packageManagerFallback: t("environmentGit.packageManagerFallback"),
				packageManagerHint: t("environmentGit.packageManagerHint"),
				ready: t("ready"),
				redetect: t("environmentGit.redetect"),
				xcodeHint: t("environmentGit.xcodeHint"),
				xcodeLaunched: t("environmentGit.xcodeLaunched"),
			},
			loading: t("loading"),
			runtime: {
				cancel: t("environmentRuntime.cancel"),
				cancelling: t("environmentRuntime.cancelling"),
				detecting: t("environmentRuntime.detecting"),
				install: t("environmentRuntime.install"),
				installing: t("environmentRuntime.installing"),
				redetect: t("environmentRuntime.redetect"),
				repair: t("environmentRuntime.repair"),
				uninstall: t("environmentRuntime.uninstall"),
				uninstalling: t("environmentRuntime.uninstalling"),
			},
			sections: {
				runtime: t(SETTINGS_SECTION["environment-runtime"].titleKey),
				tools: t(SETTINGS_SECTION["environment-tools"].titleKey),
			},
			title: t("environment"),
		}),
		[t],
	);

	const runtimes = useMemo<EnvironmentRuntimeCardModel[] | null>(() => {
		if (!status) return null;
		const descriptions: Record<EnvironmentRuntimeKind, string> = {
			node: t("environmentNodeDesc"),
			python: t("environmentPythonDesc"),
		};
		return RUNTIME_KINDS.map((kind): EnvironmentRuntimeCardModel => {
			const runtime = status[kind];
			const name = RUNTIME_NAMES[kind];
			const { system } = runtime;
			const systemIncompatible = Boolean(system && !system.compatible);
			const sourceLabel =
				runtime.activeSource === "system"
					? t("environmentRuntime.sourceSystem")
					: runtime.activeSource === "managed"
						? t("environmentRuntime.sourceManaged")
						: null;
			const stateText = runtime.ready
				? [t("ready"), runtime.activeVersion, sourceLabel].filter(Boolean).join(" · ")
				: systemIncompatible
					? t("environmentRuntime.incompatible")
					: t("environmentRuntime.notDetected");

			const details: { label: string; value: string }[] = [];
			if (runtime.ready && runtime.executablePath) {
				details.push({ label: t("environmentRuntime.activePath"), value: runtime.executablePath });
			}
			details.push({
				label: t("environmentRuntime.systemLabel"),
				value: system
					? [system.version, system.path, system.compatible ? null : t("environmentRuntime.incompatibleSuffix")]
							.filter(Boolean)
							.join(" · ")
					: t("environmentRuntime.notDetected"),
			});
			const recommended =
				runtime.supported && runtime.managedVersion !== runtime.recommendedVersion
					? t("environmentRuntime.recommended", { version: runtime.recommendedVersion })
					: null;
			details.push({
				label: t("environmentRuntime.managedLabel"),
				value: [runtime.managedVersion ?? t("environmentRuntime.notInstalled"), recommended]
					.filter(Boolean)
					.join(" · "),
			});

			let hint: string | null = null;
			if (!runtime.ready && !runtime.supported) {
				hint = t("environmentRuntime.unsupportedHint", { name });
			} else if (!runtime.ready && system && systemIncompatible) {
				hint = t("environmentRuntime.incompatibleHint", { name, version: system.version });
			} else if (!runtime.ready) {
				hint = t("environmentRuntime.missingHint", { name });
			} else if (runtime.activeSource === "system" && runtime.supported) {
				hint = t("environmentRuntime.systemPreferredHint", { name });
			}

			const operation = operations[kind] ?? null;
			return {
				kind,
				name,
				description: descriptions[kind],
				ready: runtime.ready,
				stateText,
				details,
				hint,
				notice: notices[kind] ?? null,
				operation,
				cancelling: cancelling[kind] === true,
				disabled: operation !== null || detecting,
				primaryAction: runtime.supported ? (runtime.managedVersion ? "repair" : "install") : null,
				canUninstall: Boolean(runtime.managedVersion),
			};
		});
	}, [cancelling, detecting, notices, operations, status, t]);

	return {
		actions: { cancelInstall, copyGitCommand, install, installGit, openGitDownload, redetect, requestUninstall },
		canRedetect: !detecting && Object.keys(operations).length === 0,
		detecting,
		error,
		git: {
			busy: gitInstalling ? "install" : detecting ? "detect" : null,
			commandCopied,
			installerLaunched,
		},
		labels,
		runtimes,
		status,
	};
}
