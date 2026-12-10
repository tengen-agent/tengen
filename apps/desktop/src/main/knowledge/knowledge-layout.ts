import { join } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";

export function getKnowledgeRoot(): string {
	return join(getTengenHomePath(), "knowledges");
}
