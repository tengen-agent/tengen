import type { McpConfigData, McpServerConfigData, ProjectMcpConfigSnapshot } from "@preload/api";
import { useCallback, useEffect, useRef, useState } from "react";

export interface ProjectMcpModel {
	readonly projectCwd: string | undefined;
	readonly config: McpConfigData;
	readonly compat: McpConfigData;
	readonly editable: boolean;
	readonly reason?: "remote";
	readonly loading: boolean;
	readonly saving: boolean;
	readonly error: string | null;
	readonly refresh: () => Promise<void>;
	readonly toggleServer: (name: string, enabled: boolean) => Promise<void>;
	readonly upsertServer: (name: string, server: McpServerConfigData, previousName?: string) => Promise<void>;
	readonly removeServer: (name: string) => Promise<void>;
}

const EMPTY_CONFIG: McpConfigData = { mcpServers: {} };

export function useProjectMcpModel(projectCwd?: string): ProjectMcpModel {
	const [snapshot, setSnapshot] = useState<ProjectMcpConfigSnapshot>({
		config: EMPTY_CONFIG,
		compat: EMPTY_CONFIG,
		editable: true,
	});
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const requestSeqRef = useRef(0);

	const load = useCallback(async () => {
		if (!projectCwd) {
			setSnapshot({ config: EMPTY_CONFIG, compat: EMPTY_CONFIG, editable: true });
			setLoading(false);
			setError(null);
			return;
		}
		const seq = ++requestSeqRef.current;
		setLoading(true);
		setError(null);
		try {
			const next = await window.tengen.mcp.getProject(projectCwd);
			if (seq !== requestSeqRef.current) return;
			setSnapshot(next);
		} catch (err: unknown) {
			if (seq !== requestSeqRef.current) return;
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (seq === requestSeqRef.current) setLoading(false);
		}
	}, [projectCwd]);

	useEffect(() => {
		void load();
	}, [load]);

	const saveNext = useCallback(
		async (nextConfig: McpConfigData) => {
			if (!projectCwd || !snapshot.editable) return;
			setSaving(true);
			setError(null);
			try {
				await window.tengen.mcp.setProject(projectCwd, nextConfig);
				setSnapshot((current) => ({ ...current, config: nextConfig }));
			} catch (err: unknown) {
				setError(err instanceof Error ? err.message : String(err));
				throw err;
			} finally {
				setSaving(false);
			}
		},
		[projectCwd, snapshot.editable],
	);

	const toggleServer = useCallback(
		async (name: string, enabled: boolean) => {
			const existing = snapshot.config.mcpServers[name];
			if (!existing) return;
			const nextServer: McpServerConfigData = { ...existing, disabled: !enabled };
			await saveNext({
				mcpServers: {
					...snapshot.config.mcpServers,
					[name]: nextServer,
				},
			});
		},
		[saveNext, snapshot.config.mcpServers],
	);

	const upsertServer = useCallback(
		async (name: string, server: McpServerConfigData, previousName?: string) => {
			const nextServers: Record<string, McpServerConfigData> = { ...snapshot.config.mcpServers };
			if (previousName && previousName !== name) {
				delete nextServers[previousName];
			}
			nextServers[name] = server;
			await saveNext({ mcpServers: nextServers });
		},
		[saveNext, snapshot.config.mcpServers],
	);

	const removeServer = useCallback(
		async (name: string) => {
			const nextServers: Record<string, McpServerConfigData> = { ...snapshot.config.mcpServers };
			delete nextServers[name];
			await saveNext({ mcpServers: nextServers });
		},
		[saveNext, snapshot.config.mcpServers],
	);

	return {
		projectCwd,
		config: snapshot.config,
		compat: snapshot.compat,
		editable: snapshot.editable,
		reason: snapshot.reason,
		loading,
		saving,
		error,
		refresh: load,
		toggleServer,
		upsertServer,
		removeServer,
	};
}
