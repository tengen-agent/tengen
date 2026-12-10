export interface ProviderHeaderRow {
	readonly id: string;
	readonly key: string;
	readonly value: string;
}

export interface CommonHeaderPreset {
	readonly key: string;
	readonly defaultValue?: string;
	readonly descriptionKey:
		| "headerPresetUserAgent"
		| "headerPresetClientName"
		| "headerPresetTitle"
		| "headerPresetHttpReferer"
		| "headerPresetAnthropicBeta"
		| "headerPresetOpenAiOrg"
		| "headerPresetOpenAiProject"
		| "headerPresetXApiKey"
		| "headerPresetAuthorization";
}

export const COMMON_PROVIDER_HEADERS: readonly CommonHeaderPreset[] = [
	{ key: "User-Agent", defaultValue: "Tengen", descriptionKey: "headerPresetUserAgent" },
	{ key: "X-Client-Name", defaultValue: "Tengen", descriptionKey: "headerPresetClientName" },
	{ key: "X-Title", defaultValue: "Tengen", descriptionKey: "headerPresetTitle" },
	{ key: "HTTP-Referer", defaultValue: "", descriptionKey: "headerPresetHttpReferer" },
	{ key: "anthropic-beta", defaultValue: "", descriptionKey: "headerPresetAnthropicBeta" },
	{ key: "OpenAI-Organization", defaultValue: "", descriptionKey: "headerPresetOpenAiOrg" },
	{ key: "OpenAI-Project", defaultValue: "", descriptionKey: "headerPresetOpenAiProject" },
	{ key: "X-API-Key", defaultValue: "", descriptionKey: "headerPresetXApiKey" },
	{ key: "Authorization", defaultValue: "Bearer ", descriptionKey: "headerPresetAuthorization" },
];

let nextHeaderRowSeq = 0;

export function createHeaderRow(key = "", value = ""): ProviderHeaderRow {
	nextHeaderRowSeq += 1;
	return { id: `hdr-${nextHeaderRowSeq}`, key, value };
}

export function headersRecordToRows(headers?: Record<string, string>): ProviderHeaderRow[] {
	if (!headers) return [];
	return Object.entries(headers).map(([key, value]) => createHeaderRow(key, value));
}

export function rowsToHeadersRecord(rows: readonly ProviderHeaderRow[]): Record<string, string> | undefined {
	const entries: Array<[string, string]> = [];
	for (const row of rows) {
		const key = row.key.trim();
		if (!key) continue;
		entries.push([key, row.value.trim()]);
	}
	if (entries.length === 0) return undefined;
	return Object.fromEntries(entries);
}

/**
 * 添加常用请求头：
 * - 若列表里已有同名 key（不区分大小写），不重复新增；仅当原值为空且预设给了默认值时补全。
 * - 若存在整行为空的占位行，直接复用第一条空行，避免多出无用空行。
 */
export function addPresetHeaderRow(
	rows: readonly ProviderHeaderRow[],
	preset: { key: string; defaultValue?: string },
): ProviderHeaderRow[] {
	const target = preset.key.trim().toLowerCase();
	const existingIndex = rows.findIndex((row) => row.key.trim().toLowerCase() === target);
	if (existingIndex >= 0) {
		const existing = rows[existingIndex];
		if (!existing) return [...rows];
		if (!existing.value.trim() && preset.defaultValue) {
			return rows.map((row, index) =>
				index === existingIndex ? { ...row, value: preset.defaultValue ?? "" } : row,
			);
		}
		return [...rows];
	}

	const emptyIndex = rows.findIndex((row) => !row.key.trim() && !row.value.trim());
	if (emptyIndex >= 0) {
		return rows.map((row, index) =>
			index === emptyIndex ? { ...row, key: preset.key, value: preset.defaultValue ?? "" } : row,
		);
	}

	return [...rows, createHeaderRow(preset.key, preset.defaultValue ?? "")];
}

export type ParseHeadersJsonResult =
	| { readonly ok: true; readonly rows: ProviderHeaderRow[] }
	| { readonly ok: false; readonly reason: "invalid-json" | "not-object" | "empty" };

/**
 * 解析用户粘贴的 JSON 请求头对象并与现有行合并：
 * 同名 key（不区分大小写）更新值，新 key 追加到末尾，跳过纯空占位行。
 */
export function mergeHeadersFromJson(
	currentRows: readonly ProviderHeaderRow[],
	rawJson: string,
): ParseHeadersJsonResult {
	const trimmed = rawJson.trim();
	if (!trimmed) return { ok: false, reason: "empty" };

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { ok: false, reason: "invalid-json" };
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, reason: "not-object" };
	}

	const incoming: Array<[string, string]> = [];
	for (const [rawKey, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
		const key = rawKey.trim();
		if (!key) continue;
		if (rawValue === null || rawValue === undefined) continue;
		if (typeof rawValue === "object") return { ok: false, reason: "not-object" };
		incoming.push([key, String(rawValue)]);
	}

	if (incoming.length === 0) {
		return { ok: false, reason: "empty" };
	}

	const next = currentRows.filter((row) => row.key.trim() || row.value.trim());
	for (const [key, value] of incoming) {
		const lower = key.toLowerCase();
		const existingIndex = next.findIndex((row) => row.key.trim().toLowerCase() === lower);
		if (existingIndex >= 0) {
			const existing = next[existingIndex];
			if (existing) next[existingIndex] = { ...existing, key, value };
		} else {
			next.push(createHeaderRow(key, value));
		}
	}

	return { ok: true, rows: next };
}

export function serializeHeadersJson(rows: readonly ProviderHeaderRow[]): string {
	const record = rowsToHeadersRecord(rows);
	return JSON.stringify(record ?? {}, null, 2);
}
