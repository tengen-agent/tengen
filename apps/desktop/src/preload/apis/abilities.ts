import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";
import { onIpcEvent, onIpcVoidEvent } from "./helper.js";

export function createAbilitiesApi(ipc: IpcRenderer): Pick<DesktopApi, "abilities"> {
	return {
		abilities: {
			getLedger: () => ipc.invoke("tengen:abilities:get-ledger"),
			listLocalPresentations: () => ipc.invoke("tengen:abilities:list-local-presentations"),
			recordMcpInstall: (runtimeName, version, metadata) =>
				ipc.invoke("tengen:abilities:record-mcp-install", runtimeName, version, metadata),
			listOpenMarketplace: () => ipc.invoke("tengen:abilities:list-open-marketplace"),
			refreshOpenMarketplace: () => ipc.invoke("tengen:abilities:refresh-open-marketplace"),
			listOpenMarketplaces: () => ipc.invoke("tengen:abilities:list-open-marketplaces"),
			refreshOpenMarketplaces: () => ipc.invoke("tengen:abilities:refresh-open-marketplaces"),
			listMarketplaceSources: () => ipc.invoke("tengen:abilities:list-marketplace-sources"),
			addMarketplaceSource: (input) => ipc.invoke("tengen:abilities:add-marketplace-source", input),
			updateMarketplaceSource: (id, input) => ipc.invoke("tengen:abilities:update-marketplace-source", id, input),
			clearMarketplaceSourceCredential: (id) =>
				ipc.invoke("tengen:abilities:clear-marketplace-source-credential", id),
			removeMarketplaceSource: (id) => ipc.invoke("tengen:abilities:remove-marketplace-source", id),
			refreshMarketplaceSource: (id) => ipc.invoke("tengen:abilities:refresh-marketplace-source", id),
			onOpenMarketplacesUpdated: (handler) =>
				onIpcVoidEvent(ipc, "tengen:abilities:open-marketplaces-updated", handler),
			installOpenAbility: (type, slug, sourceId) =>
				ipc.invoke("tengen:abilities:install-open-ability", type, slug, sourceId),
			prepareOpenMcpAbility: (slug, sourceId) =>
				ipc.invoke("tengen:abilities:prepare-open-mcp-ability", slug, sourceId),
			onMcpRuntimeProgress: (handler) => onIpcEvent(ipc, "tengen:abilities:mcp-runtime-progress", handler),
			getOpenMcpSetupStatus: () => ipc.invoke("tengen:abilities:get-open-mcp-setup-status"),
			removeOpenMcpRuntime: (slug, sourceId) =>
				ipc.invoke("tengen:abilities:remove-open-mcp-runtime", slug, sourceId),
		},
	};
}
