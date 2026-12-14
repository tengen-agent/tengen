import type { AddMarketplaceSourceInput, OpenMarketplaceCatalog, UpdateMarketplaceSourceInput } from "@preload/api";
import { i18n } from "@shared/i18n";
import { useCallback, useEffect, useRef, useState } from "react";

const EMPTY_CATALOG: OpenMarketplaceCatalog = { sources: [], snapshots: [], abilities: [], failedSourceIds: [] };

/** Owns GitHub catalog reads and mutations; all entry points share the same request ordering. */
export function useOpenMarketplaceData() {
	const [catalog, setCatalog] = useState<OpenMarketplaceCatalog>(EMPTY_CATALOG);
	const [refreshing, setRefreshing] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	const generation = useRef(0);
	const active = useRef(0);
	const mounted = useRef(true);
	const pendingUpdate = useRef(false);

	const run = useCallback(async (task: () => Promise<OpenMarketplaceCatalog>): Promise<OpenMarketplaceCatalog> => {
		const ticket = ++generation.current;
		active.current++;
		setRefreshing(true);
		try {
			const value = await task();
			if (mounted.current && ticket === generation.current) {
				setCatalog(value);
				setLoadFailed(false);
			}
			return value;
		} catch (error) {
			if (mounted.current && ticket === generation.current) setLoadFailed(true);
			throw error;
		} finally {
			active.current--;
			if (mounted.current && active.current === 0) setRefreshing(false);
		}
	}, []);

	const load = useCallback(
		(force: boolean) =>
			run(() =>
				force ? window.tengen.abilities.refreshOpenMarketplaces() : window.tengen.abilities.listOpenMarketplaces(),
			),
		[run],
	);

	const refreshSource = useCallback(
		async (id: string): Promise<void> => {
			await run(async () => {
				await window.tengen.abilities.refreshMarketplaceSource(id);
				return window.tengen.abilities.listOpenMarketplaces();
			});
		},
		[run],
	);

	const addSource = useCallback(
		async (input: AddMarketplaceSourceInput): Promise<void> => {
			await run(async () => {
				const source = await window.tengen.abilities.addMarketplaceSource(input);
				// A valid source remains configured when syncing fails, so the user can retry it.
				await window.tengen.abilities.refreshMarketplaceSource(source.id);
				return window.tengen.abilities.listOpenMarketplaces();
			});
		},
		[run],
	);

	const updateSource = useCallback(
		async (id: string, input: UpdateMarketplaceSourceInput): Promise<void> => {
			await run(async () => {
				await window.tengen.abilities.updateMarketplaceSource(id, input);
				if (input.ref !== undefined || input.enabled === true)
					await window.tengen.abilities.refreshMarketplaceSource(id);
				return window.tengen.abilities.listOpenMarketplaces();
			});
		},
		[run],
	);

	const removeSource = useCallback(
		async (id: string): Promise<void> => {
			await run(async () => {
				await window.tengen.abilities.removeMarketplaceSource(id);
				return window.tengen.abilities.listOpenMarketplaces();
			});
		},
		[run],
	);

	const clearCredential = useCallback(
		async (id: string): Promise<void> => {
			await run(async () => {
				await window.tengen.abilities.clearMarketplaceSourceCredential(id);
				return window.tengen.abilities.listOpenMarketplaces();
			});
		},
		[run],
	);

	useEffect(() => {
		mounted.current = true;
		const unsubscribe = window.tengen.abilities.onOpenMarketplacesUpdated(() => {
			if (active.current > 0) pendingUpdate.current = true;
			else void load(false).catch(() => undefined);
		});
		return () => {
			mounted.current = false;
			generation.current++;
			unsubscribe();
		};
	}, [load]);

	useEffect(() => {
		if (!refreshing && pendingUpdate.current) {
			pendingUpdate.current = false;
			void load(false).catch(() => undefined);
		}
	}, [load, refreshing]);

	const failedSources = catalog.sources.filter(
		(source) => source.enabled && catalog.failedSourceIds.includes(source.id),
	);
	const outdatedNames: string[] = [];
	const failedNames: string[] = [];
	const mismatches: string[] = [];
	for (const source of failedSources) {
		const snapshot = catalog.snapshots.find((item) => item.sourceId === source.id);
		if (snapshot?.error === "app-outdated") {
			outdatedNames.push(source.name);
		} else if (snapshot?.error === "ability-mismatch" && snapshot.mismatchedAbility) {
			mismatches.push(
				i18n.t("abilities:error.sourceMismatch", {
					source: source.name,
					ability: snapshot.mismatchedAbility,
				}),
			);
		} else {
			failedNames.push(source.name);
		}
	}
	const messages = [
		...mismatches,
		failedNames.length ? i18n.t("abilities:error.sourcesFailed", { names: failedNames.join(", ") }) : null,
		outdatedNames.length ? i18n.t("abilities:error.sourcesOutdated", { names: outdatedNames.join(", ") }) : null,
	].filter((message): message is string => message !== null);
	const error = loadFailed ? i18n.t("abilities:error.loadFailed") : messages.join(" ") || null;
	return { catalog, refreshing, error, load, refreshSource, addSource, updateSource, removeSource, clearCredential };
}
