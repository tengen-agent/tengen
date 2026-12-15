import type { JSX, ReactNode } from "react";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	cn,
} from "@tengen-agent/ui";
import { ProviderIcon } from "../shared/provider-icon";
import { InputField } from "./SettingsFormFields";

export interface AddAiServiceCustomOption {
	readonly title: string;
	readonly subtitle: string;
}

export interface AddAiServicePresetOption {
	readonly id: string;
	readonly displayName: string;
	readonly icon?: string;
	readonly subtitle: string;
	readonly statusLabel?: string;
}

export interface AddAiServiceSelectedPreset {
	readonly id: string;
	readonly displayName: string;
	readonly icon?: string;
	readonly subtitle: string;
	readonly adopted: boolean;
	readonly hasApiKey: boolean;
	readonly error: string | null;
}

export interface AddAiServiceDialogViewLabels {
	readonly title: string;
	readonly description: string;
	readonly searchPlaceholder: string;
	readonly clearSearch: string;
	readonly noMatchingServices: string;
	readonly refreshCatalog: string;
	readonly apiKeySectionTitle: string;
	readonly externalSectionTitle: string;
	readonly back: string;
	readonly cancel: string;
	readonly enable: string;
	readonly save: string;
	readonly apiKeyLabel: string;
	readonly apiKeyDirect: (name: string) => string;
	readonly apiKeyPlaceholder: string;
	readonly encryptedApiKeyPlaceholder: string;
	readonly copyApiKey: string;
}

export interface AddAiServiceDialogViewProps {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly search: string;
	readonly onSearchChange: (value: string) => void;
	readonly catalogError: string | null;
	readonly refreshingCatalog: boolean;
	readonly onRefreshCatalog: () => void;
	readonly customOption: AddAiServiceCustomOption | null;
	readonly apiKeyPresets: readonly AddAiServicePresetOption[];
	readonly externalPresets: readonly AddAiServicePresetOption[];
	readonly selectedPreset: AddAiServiceSelectedPreset | null;
	readonly children?: ReactNode;
	readonly draftKey: string;
	readonly saving: boolean;
	readonly onSelectCustom: () => void;
	readonly onSelectPreset: (id: string) => void;
	readonly onBackToList: () => void;
	readonly onDraftKeyChange: (value: string) => void;
	readonly onSubmitPresetKey: () => void;
	readonly onCopyApiKey?: () => void;
	readonly labels: AddAiServiceDialogViewLabels;
}

const SERVICE_CARD_CLASS =
	"flex min-w-0 items-center gap-3 rounded-xl border border-border/60 bg-card/50 px-3.5 py-3 text-left transition-colors hover:border-primary/40 hover:bg-accent/40 focus-visible:outline-1 focus-visible:outline-ring";

export function AddAiServiceDialogView({
	open,
	onOpenChange,
	search,
	onSearchChange,
	catalogError,
	refreshingCatalog,
	onRefreshCatalog,
	customOption,
	apiKeyPresets,
	externalPresets,
	selectedPreset,
	children,
	draftKey,
	saving,
	onSelectCustom,
	onSelectPreset,
	onBackToList,
	onDraftKeyChange,
	onSubmitPresetKey,
	onCopyApiKey,
	labels,
}: AddAiServiceDialogViewProps): JSX.Element {
	const hasApiKeyGroup = customOption !== null || apiKeyPresets.length > 0;
	const hasExternalGroup = externalPresets.length > 0;
	const hasAnyResults = hasApiKeyGroup || hasExternalGroup;

	const trySubmit = (): void => {
		if (draftKey.trim() && !saving) onSubmitPresetKey();
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && saving) return;
				onOpenChange(next);
			}}
		>
			<DialogContent
				className={cn(
					"flex flex-col gap-0 overflow-hidden p-0",
					selectedPreset ? "sm:max-w-[440px]" : "max-h-[min(86vh,680px)] sm:max-w-[680px]",
				)}
			>
				{selectedPreset ? (
					<div className="flex flex-col gap-4 p-5">
						<div className="flex items-center">
							<Button
								variant="ghost"
								size="sm"
								onClick={onBackToList}
								disabled={saving}
								className="-ml-2 h-7 gap-1 px-2 text-[12px] text-muted-foreground hover:text-foreground"
							>
								<span className="icon-[solar--arrow-left-linear] h-3.5 w-3.5" aria-hidden="true" />
								{labels.back}
							</Button>
						</div>
						<DialogHeader className="gap-1.5 text-left">
							<DialogTitle className="flex items-center gap-2.5 text-[15px] font-semibold text-foreground">
								<ProviderIcon symbol={selectedPreset.icon} className="h-7 w-7 shrink-0" />
								<span className="min-w-0 truncate">{selectedPreset.displayName}</span>
							</DialogTitle>
							<DialogDescription className="text-[12px] text-muted-foreground">
								{selectedPreset.subtitle}
							</DialogDescription>
						</DialogHeader>
						<div className="flex flex-col gap-2">
							<label htmlFor="add-ai-service-api-key" className="text-[13px] font-medium text-foreground">
								{labels.apiKeyLabel}
							</label>
							<p className="text-[11px] text-muted-foreground">
								{labels.apiKeyDirect(selectedPreset.displayName)}
							</p>
							<div className="flex items-center gap-1.5">
								<div className="min-w-0 flex-1">
									<InputField
										id="add-ai-service-api-key"
										value={draftKey}
										onChange={onDraftKeyChange}
										placeholder={
											selectedPreset.hasApiKey
												? labels.encryptedApiKeyPlaceholder
												: labels.apiKeyPlaceholder
										}
										type="password"
										disabled={saving}
										autoFocus
										aria-label={labels.apiKeyDirect(selectedPreset.displayName)}
										className="h-10 rounded-xl px-3.5 text-[14px]"
										onKeyDown={(event) => {
											if (event.key === "Enter") {
												event.preventDefault();
												trySubmit();
											}
										}}
									/>
								</div>
								{selectedPreset.hasApiKey && onCopyApiKey && (
									<Button
										variant="ghost"
										size="icon-sm"
										onClick={onCopyApiKey}
										title={labels.copyApiKey}
										aria-label={labels.copyApiKey}
										className="shrink-0 text-muted-foreground hover:text-foreground"
									>
										<span className="icon-[solar--copy-linear] h-3.5 w-3.5" />
									</Button>
								)}
							</div>
							{selectedPreset.error && (
								<div className="flex items-start gap-1.5 pt-1 text-[12px] text-amber-400">
									<span className="icon-[solar--danger-circle-linear] mt-0.5 h-3.5 w-3.5 shrink-0" />
									<span className="min-w-0">{selectedPreset.error}</span>
								</div>
							)}
						</div>
						{children}
						<DialogFooter>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => onOpenChange(false)}
								disabled={saving}
							>
								{labels.cancel}
							</Button>
							<Button
								variant="primary"
								size="sm"
								onClick={trySubmit}
								disabled={!draftKey.trim() || saving}
							>
								{selectedPreset.adopted ? labels.save : labels.enable}
							</Button>
						</DialogFooter>
					</div>
				) : (
					<>
						<div className="border-b border-border/60 px-5 pb-3.5 pt-5">
							<DialogHeader className="gap-1 pr-8 text-left">
								<div className="flex items-center justify-between gap-2">
									<DialogTitle className="text-[15px] font-semibold text-foreground">
										{labels.title}
									</DialogTitle>
									<Button
										variant="ghost"
										size="icon-sm"
										onClick={onRefreshCatalog}
										disabled={refreshingCatalog}
										title={labels.refreshCatalog}
										aria-label={labels.refreshCatalog}
										className="text-muted-foreground hover:text-foreground"
									>
										<span
											className={cn(
												"icon-[solar--refresh-linear] h-4 w-4",
												refreshingCatalog && "animate-spin",
											)}
										/>
									</Button>
								</div>
								<DialogDescription className="text-[12px] text-muted-foreground">
									{labels.description}
								</DialogDescription>
							</DialogHeader>
							<div className="relative mt-3">
								<span
									className="icon-[solar--magnifer-linear] pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70"
									aria-hidden="true"
								/>
								<input
									type="text"
									value={search}
									onChange={(event) => onSearchChange(event.target.value)}
									placeholder={labels.searchPlaceholder}
									aria-label={labels.searchPlaceholder}
									autoFocus
									className="h-9 w-full rounded-lg border border-input bg-secondary/70 pl-9 pr-8 text-[13px] text-foreground placeholder:text-muted-foreground/60 outline-none transition-colors hover:bg-accent/50 focus:border-ring"
								/>
								{search && (
									<Button
										variant="ghost"
										size="icon-xs"
										onClick={() => onSearchChange("")}
										title={labels.clearSearch}
										aria-label={labels.clearSearch}
										className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
									>
										<span className="icon-[solar--close-circle-linear] h-3.5 w-3.5" />
									</Button>
								)}
							</div>
						</div>

						{catalogError && (
							<div className="flex items-start gap-2 border-b border-border/60 bg-amber-500/15 px-5 py-2.5 text-[12px] text-amber-400">
								<span className="icon-[solar--danger-circle-linear] mt-0.5 h-3.5 w-3.5 shrink-0" />
								<span className="min-w-0">{catalogError}</span>
							</div>
						)}

						<div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
							{hasApiKeyGroup && (
								<div className="space-y-2.5">
									<div className="text-[11px] font-medium text-muted-foreground">
										{labels.apiKeySectionTitle}
									</div>
									<div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2.5">
										{customOption && (
											<button
												type="button"
												onClick={onSelectCustom}
												className={SERVICE_CARD_CLASS}
											>
												<span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-secondary/70 text-muted-foreground">
													<span className="icon-[solar--add-linear] h-4 w-4" aria-hidden="true" />
												</span>
												<span className="min-w-0 flex-1">
													<span className="block truncate text-[13px] font-medium text-foreground">
														{customOption.title}
													</span>
													<span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
														{customOption.subtitle}
													</span>
												</span>
											</button>
										)}
										{apiKeyPresets.map((item) => (
											<button
												key={item.id}
												type="button"
												onClick={() => onSelectPreset(item.id)}
												className={SERVICE_CARD_CLASS}
											>
												<ProviderIcon symbol={item.icon} className="h-7 w-7 shrink-0" />
												<span className="min-w-0 flex-1">
													<span className="flex items-center gap-1.5">
														<span className="truncate text-[13px] font-medium text-foreground">
															{item.displayName}
														</span>
														{item.statusLabel && (
															<span className="shrink-0 whitespace-nowrap rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
																{item.statusLabel}
															</span>
														)}
													</span>
													<span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
														{item.subtitle}
													</span>
												</span>
											</button>
										))}
									</div>
								</div>
							)}

							{hasExternalGroup && (
								<div className="space-y-2.5">
									<div className="text-[11px] font-medium text-muted-foreground">
										{labels.externalSectionTitle}
									</div>
									<div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2.5">
										{externalPresets.map((item) => (
											<button
												key={item.id}
												type="button"
												onClick={() => onSelectPreset(item.id)}
												className={SERVICE_CARD_CLASS}
											>
												<ProviderIcon symbol={item.icon} className="h-7 w-7 shrink-0" />
												<span className="min-w-0 flex-1">
													<span className="flex items-center gap-1.5">
														<span className="truncate text-[13px] font-medium text-foreground">
															{item.displayName}
														</span>
														{item.statusLabel && (
															<span className="shrink-0 whitespace-nowrap rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
																{item.statusLabel}
															</span>
														)}
													</span>
													<span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
														{item.subtitle}
													</span>
												</span>
											</button>
										))}
									</div>
								</div>
							)}

							{!hasAnyResults && (
								<div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
									<p className="text-[12px] text-muted-foreground">{labels.noMatchingServices}</p>
									{search && (
										<Button variant="ghost" size="sm" onClick={() => onSearchChange("")}>
											{labels.clearSearch}
										</Button>
									)}
								</div>
							)}
						</div>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
