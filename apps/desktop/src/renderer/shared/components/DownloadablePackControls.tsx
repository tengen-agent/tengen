import { Button } from "@shared/components/ui/button";

const MIB = 1024 * 1024;

/** 主进程按需资源包（语音模型、OCR 引擎等）对 Renderer 暴露的安装状态的公共部分。 */
export interface DownloadablePackState {
	readonly phase: "unsupported" | "not-installed" | "downloading" | "ready" | "failed";
	readonly totalBytes: number;
	readonly downloadedBytes?: number;
	readonly damaged?: boolean;
	readonly errorCode?: "network" | "timeout" | "integrity" | "storage";
}

/** 以 MiB 显示体积，与发布说明中的「约 160 MiB」口径一致。 */
export function formatPackSize(bytes: number): string {
	const mib = bytes / MIB;
	return `${mib >= 10 ? Math.round(mib) : mib.toFixed(1)} MiB`;
}

export function packProgressPercent(state: DownloadablePackState): number {
	if (state.totalBytes <= 0) return 0;
	return Math.min(100, Math.floor(((state.downloadedBytes ?? 0) / state.totalBytes) * 100));
}

/** 调用方按自己的 i18n 命名空间解析好的文案。 */
export interface DownloadablePackLabels {
	readonly downloading: (downloaded: string, total: string) => string;
	readonly ready: string;
	readonly failed: string;
	readonly notInstalled: string;
	readonly damaged: string;
	readonly unsupported: string;
	readonly errors: Readonly<Record<NonNullable<DownloadablePackState["errorCode"]>, string>>;
	readonly download: string;
	readonly redownload: string;
	readonly cancel: string;
	readonly retry: string;
	readonly remove: string;
	readonly progress: string;
}

export interface DownloadablePackControlsProps {
	readonly state: DownloadablePackState;
	readonly labels: DownloadablePackLabels;
	readonly onInstall: () => void;
	readonly onCancel: () => void;
	/** 仅在允许移除已安装内容的位置（设置页）提供。 */
	readonly onRemove?: () => void;
}

/**
 * 按需资源包的安装状态与操作：未安装/损坏时下载，下载中显示进度并可取消，
 * 失败时说明原因并重试，就绪后可选移除。只呈现状态并转发用户意图，不直接调用 IPC。
 */
export function DownloadablePackControls({
	state,
	labels,
	onInstall,
	onCancel,
	onRemove,
}: DownloadablePackControlsProps): JSX.Element {
	const percent = packProgressPercent(state);

	let statusText: string;
	let statusClass = "text-muted-foreground";
	let action: JSX.Element | null = null;
	switch (state.phase) {
		case "downloading":
			statusText = labels.downloading(formatPackSize(state.downloadedBytes ?? 0), formatPackSize(state.totalBytes));
			action = (
				<Button variant="outline" size="sm" type="button" onClick={onCancel}>
					{labels.cancel}
				</Button>
			);
			break;
		case "ready":
			statusText = labels.ready;
			statusClass = "text-emerald-400";
			action = onRemove ? (
				<Button variant="destructive" size="sm" type="button" onClick={onRemove}>
					<span className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" />
					{labels.remove}
				</Button>
			) : null;
			break;
		case "failed":
			statusText = state.errorCode ? labels.errors[state.errorCode] : labels.failed;
			statusClass = "text-destructive";
			action = (
				<Button variant="primary" size="sm" type="button" onClick={onInstall}>
					<span className="icon-[solar--refresh-linear] h-3.5 w-3.5" />
					{labels.retry}
				</Button>
			);
			break;
		case "not-installed":
			statusText = state.damaged ? labels.damaged : labels.notInstalled;
			statusClass = state.damaged ? "text-amber-400" : "text-muted-foreground";
			action = (
				<Button variant="primary" size="sm" type="button" onClick={onInstall}>
					<span className="icon-[solar--download-minimalistic-linear] h-3.5 w-3.5" />
					{state.damaged ? labels.redownload : labels.download}
				</Button>
			);
			break;
		default:
			statusText = labels.unsupported;
	}

	return (
		<div className="flex min-w-0 flex-col gap-2">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<span className={`min-w-0 text-[12px] ${statusClass}`}>{statusText}</span>
				{action}
			</div>
			{state.phase === "downloading" ? (
				<div
					role="progressbar"
					aria-label={labels.progress}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={percent}
					className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
				>
					<div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${percent}%` }} />
				</div>
			) : null}
		</div>
	);
}
