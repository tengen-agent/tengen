import type { SubagentDefinition, SubagentSettings } from "@tengen/coding-agent/session-extensions";

export interface DesktopSubagentCatalog {
	settings: SubagentSettings;
	builtins: SubagentDefinition[];
	plugins: SubagentDefinition[];
	tools: string[];
	skills: string[];
	mcp: string[];
}

export interface DesktopSubagentsApi {
	read(): Promise<DesktopSubagentCatalog>;
	save(expectedRevision: number, draft: SubagentSettings): Promise<SubagentSettings>;
	onChanged(listener: (revision: number) => void): () => void;
}
