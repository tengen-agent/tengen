import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import type { SubagentSettings } from "@tengen/coding-agent/session-extensions";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SubagentCatalog } from "../lib/subagent-settings";

type SettingsError = "loadError" | "saveError" | "conflict";

export function useSubagentSettings() {
	const [catalog, setCatalog] = useState<SubagentCatalog>();
	const [error, setError] = useState<SettingsError>();
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const version = useRef(0);
	const writing = useRef(false);
	const refreshPending = useRef(false);

	const reload = useCallback(async () => {
		if (writing.current) {
			refreshPending.current = true;
			return;
		}
		const request = ++version.current;
		setLoading(true);
		try {
			const next = await window.tengen.subagents.read();
			if (version.current !== request) return;
			setCatalog(next);
			setError(undefined);
		} catch {
			if (version.current === request) setError("loadError");
		} finally {
			if (version.current === request) setLoading(false);
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		let unsubscribe: (() => void) | undefined;
		void waitForCommittedPaint({ signal: controller.signal }).then(() => {
			if (controller.signal.aborted) return;
			unsubscribe = window.tengen.subagents.onChanged(() => void reload());
			void reload();
		});
		return () => {
			version.current++;
			controller.abort();
			unsubscribe?.();
		};
	}, [reload]);

	async function save(settings: SubagentSettings) {
		if (writing.current || loading || !catalog) return false;
		writing.current = true;
		setSaving(true);
		const request = ++version.current;
		try {
			const next = await window.tengen.subagents.save(settings.revision, settings);
			if (request !== version.current) return false;
			setCatalog({ ...catalog, settings: next });
			setError(undefined);
			return true;
		} catch (cause) {
			if (request === version.current) {
				setError(String(cause).includes("SUBAGENT_CONFIG_CONFLICT") ? "conflict" : "saveError");
			}
			return false;
		} finally {
			writing.current = false;
			if (request === version.current) {
				setSaving(false);
				if (refreshPending.current) {
					refreshPending.current = false;
					void reload();
				}
			}
		}
	}

	return { catalog, error, loading, saving, reload, save, clearError: () => setError(undefined) };
}
