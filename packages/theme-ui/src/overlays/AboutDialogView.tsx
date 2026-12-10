import { Button } from "@tengen-agent/ui";
import { cn, OVERLAY_BACKDROP_CLASS, PANEL_SHADOW_CLASS } from "@tengen-agent/ui/utils";
import { AnimatePresence, motion } from "motion/react";
import { type JSX, useRef } from "react";

export type AboutDialogCopiedField = "version" | "repository" | null;

export interface AboutDialogViewLabels {
	readonly title: string;
	readonly tagline: string;
	readonly close: string;
	readonly copyVersion: string;
	readonly copied: string;
	readonly repository: string;
	readonly copyRepository: string;
	readonly license: string;
	readonly viewReleaseNotes: string;
	readonly checkUpdates: string;
}

export interface AboutDialogViewProps {
	readonly visible: boolean;
	readonly iconSrc: string;
	readonly appName: string;
	readonly version: string;
	readonly repositoryLabel: string;
	readonly licenseLabel: string;
	readonly copiedField: AboutDialogCopiedField;
	readonly canCheckUpdates: boolean;
	readonly labels: AboutDialogViewLabels;
	readonly onCopyVersion: () => void;
	readonly onOpenRepository: () => void;
	readonly onCopyRepository: () => void;
	readonly onOpenLicense: () => void;
	readonly onViewReleaseNotes: () => void;
	readonly onCheckUpdates: () => void;
	readonly onClose: () => void;
}

/**
 * 独立的「关于项目」弹窗：展示项目名称、当前版本、简介、仓库地址与开源协议，
 * 并提供版本介绍与检查更新入口，无需进入设置页。
 */
export function AboutDialogView({
	visible,
	iconSrc,
	appName,
	version,
	repositoryLabel,
	licenseLabel,
	copiedField,
	canCheckUpdates,
	labels,
	onCopyVersion,
	onOpenRepository,
	onCopyRepository,
	onOpenLicense,
	onViewReleaseNotes,
	onCheckUpdates,
	onClose,
}: AboutDialogViewProps): JSX.Element {
	const overlayRef = useRef<HTMLDivElement>(null);
	const versionText = version ? `v${version}` : "";

	return (
		<AnimatePresence>
			{visible && (
				<motion.div
					ref={overlayRef}
					initial={{ opacity: 0 }}
					animate={{ opacity: 1 }}
					exit={{ opacity: 0 }}
					transition={{ duration: 0.15 }}
					className={cn(
						"no-drag pointer-events-auto fixed inset-0 z-[100] flex items-center justify-center",
						OVERLAY_BACKDROP_CLASS,
					)}
					onClick={(event) => {
						if (event.target === overlayRef.current) onClose();
					}}
				>
					<motion.div
						role="dialog"
						aria-modal="true"
						aria-label={labels.title}
						initial={{ opacity: 0, scale: 0.96 }}
						animate={{ opacity: 1, scale: 1 }}
						exit={{ opacity: 0, scale: 0.96 }}
						transition={{ duration: 0.15, ease: [0.25, 0.1, 0.25, 1] }}
						className={cn(
							"relative flex w-[min(440px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl border border-border/60 bg-popover text-popover-foreground outline-none",
							PANEL_SHADOW_CLASS,
						)}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							onClick={onClose}
							aria-label={labels.close}
							title={labels.close}
							className="absolute top-3.5 right-3.5 z-20"
						>
							<span aria-hidden className="icon-[solar--close-circle-linear] h-4 w-4" />
						</Button>

						<div className="px-6 pt-6 pb-4">
							<div className="flex items-center gap-3.5">
								<img
									src={iconSrc}
									alt=""
									aria-hidden
									draggable={false}
									className="h-12 w-12 shrink-0 rounded-xl border border-border/60 object-cover select-none"
								/>
								<div className="min-w-0 flex-1 pr-7">
									<div className="flex flex-wrap items-center gap-2">
										<h3 className="text-[17px] leading-snug font-semibold tracking-tight text-foreground">
											{appName}
										</h3>
										{versionText && (
											<button
												type="button"
												onClick={onCopyVersion}
												title={copiedField === "version" ? labels.copied : labels.copyVersion}
												aria-label={copiedField === "version" ? labels.copied : labels.copyVersion}
												className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-secondary px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors outline-none hover:border-border hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
											>
												<span>{versionText}</span>
												<span
													aria-hidden
													className={cn(
														"h-3 w-3 shrink-0",
														copiedField === "version"
															? "icon-[solar--check-circle-linear] text-emerald-400"
															: "icon-[solar--copy-linear] opacity-70",
													)}
												/>
											</button>
										)}
									</div>
									<p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">{labels.tagline}</p>
								</div>
							</div>
						</div>

						<div className="px-6 pb-4">
							<div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-card/40">
								<div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
									<div className="flex min-w-0 items-center gap-2.5">
										<span aria-hidden className="icon-[mdi--github] h-4 w-4 shrink-0 text-muted-foreground" />
										<span className="shrink-0 text-[13px] text-muted-foreground">{labels.repository}</span>
									</div>
									<div className="flex min-w-0 items-center gap-1">
										<button
											type="button"
											onClick={onOpenRepository}
											className="inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[13px] font-medium text-foreground transition-colors outline-none hover:text-primary focus-visible:ring-1 focus-visible:ring-ring"
										>
											<span className="truncate">{repositoryLabel}</span>
											<span
												aria-hidden
												className="icon-[solar--arrow-right-up-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground"
											/>
										</button>
										<Button
											variant="ghost"
											size="icon-xs"
											onClick={onCopyRepository}
											aria-label={copiedField === "repository" ? labels.copied : labels.copyRepository}
											title={copiedField === "repository" ? labels.copied : labels.copyRepository}
										>
											<span
												aria-hidden
												className={cn(
													"h-3.5 w-3.5",
													copiedField === "repository"
														? "icon-[solar--check-circle-linear] text-emerald-400"
														: "icon-[solar--copy-linear]",
												)}
											/>
										</Button>
									</div>
								</div>

								<button
									type="button"
									onClick={onOpenLicense}
									className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors outline-none hover:bg-accent/60 focus-visible:bg-accent/60"
								>
									<div className="flex min-w-0 items-center gap-2.5">
										<span
											aria-hidden
											className="icon-[solar--document-text-linear] h-4 w-4 shrink-0 text-muted-foreground"
										/>
										<span className="text-[13px] text-muted-foreground">{labels.license}</span>
									</div>
									<span className="inline-flex items-center gap-1 text-[13px] text-foreground">
										<span>{licenseLabel}</span>
										<span
											aria-hidden
											className="icon-[solar--arrow-right-up-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground"
										/>
									</span>
								</button>
							</div>
						</div>

						<div className="flex items-center justify-between gap-2 border-t border-border/50 bg-muted/40 px-6 py-3.5">
							<Button variant="ghost" size="sm" onClick={onViewReleaseNotes}>
								<span aria-hidden className="icon-[solar--stars-minimalistic-linear] h-3.5 w-3.5" />
								{labels.viewReleaseNotes}
							</Button>
							{canCheckUpdates && (
								<Button variant="outline" size="sm" onClick={onCheckUpdates}>
									<span aria-hidden className="icon-[solar--refresh-linear] h-3.5 w-3.5" />
									{labels.checkUpdates}
								</Button>
							)}
						</div>
					</motion.div>
				</motion.div>
			)}
		</AnimatePresence>
	);
}
