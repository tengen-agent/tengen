export const photonModule: string;
export const photonWasm: string;
export function createStandaloneEntry(entry: "cli" | "agent" | "rpc", options?: { runtime?: "node" }): string;
