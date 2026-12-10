/**
 * 服务商与模型列表的纯排序工具。
 *
 * `models.json` 中 `providers` 对象的键顺序与每个 `provider.models` 的数组顺序，
 * 直接决定设置页与聊天模型选择器的展示顺序，无需额外排序字段。
 */

export function moveArrayItem<T>(items: readonly T[], from: number, insertBefore: number): T[] | null {
	if (from < 0 || from >= items.length) return null;
	const target = Math.max(0, Math.min(insertBefore, items.length));
	if (target === from || target === from + 1) return null;

	const next = [...items];
	const [moved] = next.splice(from, 1);
	if (moved === undefined) return null;
	next.splice(target > from ? target - 1 : target, 0, moved);
	return next;
}

/**
 * 重排 `providers` 对象键顺序：`insertBeforeId` 为 null 表示移到末尾。
 * 顺序未变化时返回 null，避免无意义的落盘写回。
 */
export function reorderProvidersMap<T>(
	providers: Readonly<Record<string, T>>,
	fromId: string,
	insertBeforeId: string | null,
): Record<string, T> | null {
	const keys = Object.keys(providers);
	const fromIndex = keys.indexOf(fromId);
	if (fromIndex < 0) return null;
	const insertBefore = insertBeforeId === null ? keys.length : keys.indexOf(insertBeforeId);
	if (insertBefore < 0) return null;

	const nextKeys = moveArrayItem(keys, fromIndex, insertBefore);
	if (!nextKeys) return null;
	return Object.fromEntries(nextKeys.map((key) => [key, providers[key] as T]));
}

export function pinProviderToTop<T>(
	providers: Readonly<Record<string, T>>,
	providerId: string,
): Record<string, T> | null {
	const keys = Object.keys(providers);
	const first = keys[0];
	if (!first || first === providerId) return null;
	return reorderProvidersMap(providers, providerId, first);
}

/**
 * 按模型 id 重排模型数组：`insertBeforeId` 为 null 表示移到末尾。
 * 顺序未变化时返回 null。
 */
export function reorderProviderModels<T extends { readonly id: string }>(
	models: readonly T[],
	fromId: string,
	insertBeforeId: string | null,
): T[] | null {
	const fromIndex = models.findIndex((item) => item.id === fromId);
	if (fromIndex < 0) return null;
	const insertBefore =
		insertBeforeId === null ? models.length : models.findIndex((item) => item.id === insertBeforeId);
	if (insertBefore < 0) return null;
	return moveArrayItem(models, fromIndex, insertBefore);
}

export function pinModelToTop<T extends { readonly id: string }>(models: readonly T[], modelId: string): T[] | null {
	const first = models[0];
	if (!first || first.id === modelId) return null;
	return reorderProviderModels(models, modelId, first.id);
}

/**
 * 刷新预设服务商模型列表时保留用户已调整的顺序：
 * - 仍在最新上游列表里的旧模型按本地既有顺序保留（并刷新为最新元数据）；
 * - 上游新增的模型按上游顺序追加在末尾，不打乱用户排在前面的常用模型。
 */
export function mergePreservingModelOrder<T extends { readonly id: string }>(
	existing: readonly T[] | undefined,
	incoming: readonly T[],
): T[] {
	if (!existing || existing.length === 0) return [...incoming];
	const incomingById = new Map(incoming.map((item) => [item.id, item]));
	const merged: T[] = [];
	const seen = new Set<string>();

	for (const oldItem of existing) {
		const refreshed = incomingById.get(oldItem.id);
		if (!refreshed || seen.has(oldItem.id)) continue;
		merged.push(refreshed);
		seen.add(oldItem.id);
	}
	for (const freshItem of incoming) {
		if (seen.has(freshItem.id)) continue;
		merged.push(freshItem);
		seen.add(freshItem.id);
	}
	return merged;
}
