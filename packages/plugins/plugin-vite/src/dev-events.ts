export const TENGEN_PLUGIN_DEV_PROTOCOL_VERSION = 1;

export type TengenPluginDevEvent =
	| {
			type: "ready";
			protocolVersion: typeof TENGEN_PLUGIN_DEV_PROTOCOL_VERSION;
			pluginId: string;
			entryUrl: string;
			origin: string;
		}
	| {
			type: "update";
			pluginId: string;
			reason: "entry" | "full-reload" | "resource";
			path?: string;
			triggeredBy?: string;
		}
	| {
			type: "error";
			pluginId?: string;
			message: string;
		};

type TengenPluginDevEventListener = (event: TengenPluginDevEvent) => void;

let listener: TengenPluginDevEventListener | undefined;

export function setTengenPluginDevEventListener(nextListener: TengenPluginDevEventListener | undefined): void {
	listener = nextListener;
}

export function emitTengenPluginDevEvent(event: TengenPluginDevEvent): void {
	listener?.(event);
}
