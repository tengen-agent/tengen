export function createStandaloneEntry(
	entry: "cli" | "agent",
	options?: { runtime?: "bun" | "node" },
): string;
