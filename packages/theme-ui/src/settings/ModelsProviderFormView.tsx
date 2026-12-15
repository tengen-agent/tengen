import { type JSX, type ReactNode, useState } from "react";
import {
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	cn,
} from "@tengen-agent/ui";
import { MotionSelect } from "./MotionSelect";
import { InputField } from "./SettingsFormFields";

export interface ProviderHeaderRowView {
	readonly id: string;
	readonly key: string;
	readonly value: string;
}

export interface CommonHeaderPresetView {
	readonly key: string;
	readonly defaultValue?: string;
	readonly description?: string;
}

export interface ModelsProviderFormStateView {
	readonly name: string;
	readonly api: string;
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly headers: readonly ProviderHeaderRowView[];
	readonly authHeader?: boolean;
}

export interface ModelsProviderFormViewLabels {
	readonly providerName: string;
	readonly apiType: string;
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly apiKeyPlaceholder: string;
	readonly customHeaders: string;
	readonly headerKeyPlaceholder: string;
	readonly headerValuePlaceholder: string;
	readonly addHeader: string;
	readonly removeHeader: string;
	readonly addCommonHeader: string;
	readonly importHeadersJson: string;
	readonly copyHeadersJson: string;
	readonly importHeadersJsonPlaceholder: string;
	readonly applyImportJson: string;
	readonly noHeadersHint: string;
	readonly useAuthHeader?: string;
	readonly cancel: string;
	readonly namePlaceholder: string;
	readonly baseUrlPlaceholder: string;
	readonly copyApiKey: string;
}

export interface ModelsProviderFormViewProps {
	readonly form: ModelsProviderFormStateView;
	readonly onChange: (patch: Partial<ModelsProviderFormStateView>) => void;
	readonly onSave: () => void;
	readonly onCancel: () => void;
	readonly saving: boolean;
	readonly saveLabel: string;
	readonly apiOptions: readonly { value: string; label: string; group?: string }[];
	readonly apiError?: string;
	readonly children?: ReactNode;
	readonly labels: ModelsProviderFormViewLabels;
	readonly onCopyApiKey?: () => void;
	readonly commonHeaders?: readonly CommonHeaderPresetView[];
	readonly onAddHeader: () => void;
	readonly onUpdateHeader: (id: string, patch: { key?: string; value?: string }) => void;
	readonly onRemoveHeader: (id: string) => void;
	readonly onAddCommonHeader: (preset: CommonHeaderPresetView) => void;
	/** 返回错误文案表示解析失败；返回 null 表示导入成功并关闭导入区。 */
	readonly onImportHeadersJson?: (rawJson: string) => string | null;
	readonly onCopyHeadersJson?: () => void;
	readonly canCopyHeadersJson?: boolean;
}

export function ModelsProviderFormView({
	form,
	onChange,
	onSave,
	onCancel,
	saving,
	saveLabel,
	apiOptions,
	apiError,
	children,
	labels,
	onCopyApiKey,
	commonHeaders = [],
	onAddHeader,
	onUpdateHeader,
	onRemoveHeader,
	onAddCommonHeader,
	onImportHeadersJson,
	onCopyHeadersJson,
	canCopyHeadersJson = false,
}: ModelsProviderFormViewProps): JSX.Element {
	const [importingJson, setImportingJson] = useState(false);
	const [jsonDraft, setJsonDraft] = useState("");
	const [jsonError, setJsonError] = useState<string | null>(null);

	const activeHeaderKeys = new Set(
		form.headers.map((row) => row.key.trim().toLowerCase()).filter(Boolean),
	);
	const filledHeaderCount = activeHeaderKeys.size;

	const handleApplyImport = (): void => {
		if (!onImportHeadersJson) return;
		const error = onImportHeadersJson(jsonDraft);
		if (error) {
			setJsonError(error);
			return;
		}
		setJsonError(null);
		setJsonDraft("");
		setImportingJson(false);
	};

	const handleToggleImport = (): void => {
		setImportingJson((prev) => !prev);
		setJsonError(null);
	};

	return (
		<div className="flex flex-col gap-4">
			<div className="grid grid-cols-2 gap-3">
				<div className="col-span-2">
					<label htmlFor="provider-name-input" className="mb-1 block text-[11px] font-medium text-muted-foreground">
						{labels.providerName}
					</label>
					<InputField
						id="provider-name-input"
						value={form.name}
						onChange={(value) => onChange({ name: value })}
						placeholder={labels.namePlaceholder}
					/>
				</div>
				<div className="col-span-2">
					<label htmlFor="provider-base-url-input" className="mb-1 block text-[11px] font-medium text-muted-foreground">
						{labels.baseUrl}
					</label>
					<InputField
						id="provider-base-url-input"
						value={form.baseUrl}
						onChange={(value) => onChange({ baseUrl: value })}
						placeholder={labels.baseUrlPlaceholder}
						className="font-mono text-[12px]"
					/>
				</div>
				<div className="col-span-2 grid grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-3">
					<div className="min-w-0">
						<div className="mb-1 text-[11px] font-medium text-muted-foreground">{labels.apiType}</div>
						<MotionSelect
							aria-label={labels.apiType}
							value={form.api}
							onValueChange={(value) => onChange({ api: value })}
							options={apiOptions}
							placeholder={labels.apiType}
							triggerClassName="w-full"
						/>
					</div>
					{children}
				</div>
				{apiError && <div role="alert" className="col-span-2 text-[12px] text-destructive">{apiError}</div>}
				<div className="col-span-2">
					<label htmlFor="provider-api-key-input" className="mb-1 block text-[11px] font-medium text-muted-foreground">
						{labels.apiKey}
					</label>
					<div className="flex items-center gap-1.5">
						<div className="min-w-0 flex-1">
							<InputField
								id="provider-api-key-input"
								value={form.apiKey}
								onChange={(value) => onChange({ apiKey: value })}
								placeholder={labels.apiKeyPlaceholder}
								type="password"
							/>
						</div>
						{onCopyApiKey && (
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
				</div>
			</div>

			{/* 请求头 Key-Value 列表编辑器 */}
			<div className="rounded-xl border border-border/60 bg-card/40 p-3.5">
				<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-1.5">
						<span className="text-[12px] font-medium text-foreground">{labels.customHeaders}</span>
						{filledHeaderCount > 0 && (
							<span className="rounded-full bg-secondary px-1.5 py-px text-[10px] font-medium text-muted-foreground">
								{filledHeaderCount}
							</span>
						)}
					</div>
					<div className="flex flex-wrap items-center gap-1">
						{commonHeaders.length > 0 && (
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button
										type="button"
										variant="field"
										size="sm"
										className="h-7 gap-1 rounded-full px-2.5 text-[11px]"
									>
										<span>{labels.addCommonHeader}</span>
										<span className="icon-[solar--alt-arrow-down-linear] h-3 w-3 text-muted-foreground" aria-hidden="true" />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end" className="w-60">
									{commonHeaders.map((preset) => {
										const added = activeHeaderKeys.has(preset.key.toLowerCase());
										return (
											<DropdownMenuItem
												key={preset.key}
												onSelect={() => onAddCommonHeader(preset)}
												className="flex items-center justify-between gap-2 py-1.5"
											>
												<div className="min-w-0 flex-1">
													<div className="truncate font-mono text-[12px] font-medium text-foreground">
														{preset.key}
													</div>
													{preset.description && (
														<div className="truncate text-[10px] text-muted-foreground">
															{preset.description}
														</div>
													)}
												</div>
												{added && (
													<span
														className="icon-[solar--check-circle-linear] h-3.5 w-3.5 shrink-0 text-primary"
														aria-hidden="true"
													/>
												)}
											</DropdownMenuItem>
										);
									})}
								</DropdownMenuContent>
							</DropdownMenu>
						)}
						{onImportHeadersJson && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={handleToggleImport}
								className={cn(
									"h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground",
									importingJson && "bg-accent/60 text-foreground",
								)}
							>
								<span className="icon-[solar--import-linear] h-3.5 w-3.5" aria-hidden="true" />
								<span>{labels.importHeadersJson}</span>
							</Button>
						)}
						{onCopyHeadersJson && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={onCopyHeadersJson}
								disabled={!canCopyHeadersJson}
								className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
							>
								<span className="icon-[solar--copy-linear] h-3.5 w-3.5" aria-hidden="true" />
								<span>{labels.copyHeadersJson}</span>
							</Button>
						)}
					</div>
				</div>

				{importingJson && onImportHeadersJson && (
					<div className="mb-3 rounded-lg border border-border/60 bg-secondary/50 p-2.5">
						<textarea
							value={jsonDraft}
							onChange={(event) => {
								setJsonDraft(event.target.value);
								if (jsonError) setJsonError(null);
							}}
							placeholder={labels.importHeadersJsonPlaceholder}
							aria-label={labels.importHeadersJson}
							rows={3}
							className="w-full resize-none rounded-md border border-input bg-background/70 px-2.5 py-2 font-mono text-[12px] text-foreground placeholder:text-muted-foreground/50 outline-none transition-colors focus:border-ring"
						/>
						{jsonError && <p className="mt-1.5 text-[11px] text-destructive">{jsonError}</p>}
						<div className="mt-2 flex justify-end gap-1.5">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-7 px-2.5 text-[11px]"
								onClick={() => {
									setImportingJson(false);
									setJsonError(null);
								}}
							>
								{labels.cancel}
							</Button>
							<Button
								type="button"
								variant="primary"
								size="sm"
								className="h-7 px-2.5 text-[11px]"
								onClick={handleApplyImport}
								disabled={!jsonDraft.trim()}
							>
								{labels.applyImportJson}
							</Button>
						</div>
					</div>
				)}

				{form.headers.length === 0 ? (
					<p className="py-2 text-[11px] text-muted-foreground/80">{labels.noHeadersHint}</p>
				) : (
					<div className="flex flex-col gap-2">
						{form.headers.map((row) => (
							<div key={row.id} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
								<InputField
									value={row.key}
									onChange={(value) => onUpdateHeader(row.id, { key: value })}
									placeholder={labels.headerKeyPlaceholder}
									aria-label={labels.headerKeyPlaceholder}
									className="font-mono text-[12px]"
								/>
								<InputField
									value={row.value}
									onChange={(value) => onUpdateHeader(row.id, { value })}
									placeholder={labels.headerValuePlaceholder}
									aria-label={labels.headerValuePlaceholder}
									className="font-mono text-[12px]"
								/>
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									onClick={() => onRemoveHeader(row.id)}
									title={labels.removeHeader}
									aria-label={labels.removeHeader}
									className="text-muted-foreground/80 hover:text-destructive"
								>
									<span className="icon-[solar--close-linear] h-3.5 w-3.5" />
								</Button>
							</div>
						))}
					</div>
				)}

				<div className="mt-2.5">
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={onAddHeader}
						className="h-7 gap-1 rounded-full px-2.5 text-[11px] text-muted-foreground hover:text-foreground"
					>
						<span className="icon-[solar--add-linear] h-3 w-3" aria-hidden="true" />
						<span>{labels.addHeader}</span>
					</Button>
				</div>
			</div>

			<div className="flex justify-end gap-2 border-t border-border/50 pt-3">
				<Button variant="ghost" size="sm" onClick={onCancel}>
					{labels.cancel}
				</Button>
				<Button variant="primary" size="sm" onClick={onSave} disabled={!form.name.trim() || Boolean(apiError) || saving}>
					{saveLabel}
				</Button>
			</div>
		</div>
	);
}
