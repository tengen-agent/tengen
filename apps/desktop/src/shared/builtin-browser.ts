import { z } from "zod";

export const browserRectSchema = z.object({
	x: z.number().finite(),
	y: z.number().finite(),
	width: z.number().finite().nonnegative(),
	height: z.number().finite().nonnegative(),
});
export type BrowserRect = z.infer<typeof browserRectSchema>;

export const browserNavigationActionSchema = z.enum(["back", "forward", "reload", "stop"]);
export type BrowserNavigationAction = z.infer<typeof browserNavigationActionSchema>;

export const browserTabStateSchema = z.object({
	workspaceId: z.string().min(1),
	tabId: z.string().min(1),
	url: z.string(),
	title: z.string(),
	isLoading: z.boolean(),
	canGoBack: z.boolean(),
	canGoForward: z.boolean(),
	loadError: z.string().optional(),
	audioMuted: z.boolean(),
	audible: z.boolean(),
	discarded: z.boolean(),
	navigationVersion: z.number().int().nonnegative(),
	lastActiveAt: z.number().nonnegative(),
});
export type BrowserTabState = z.infer<typeof browserTabStateSchema>;

export const browserWorkspaceSnapshotSchema = z.object({
	workspaceId: z.string().min(1),
	tabs: z.array(browserTabStateSchema),
	activeTabId: z.string().min(1).nullable(),
});
export type BrowserWorkspaceSnapshot = z.infer<typeof browserWorkspaceSnapshotSchema>;

export const browserNavigateInputSchema = z.object({
	workspaceId: z.string().min(1),
	tabId: z.string().min(1).optional(),
	url: z.string().optional(),
	path: z.string().optional(),
	newTab: z.boolean().optional(),
	reuseMatchingOrigin: z.boolean().optional(),
	activate: z.boolean().optional(),
});
export type BrowserNavigateInput = z.infer<typeof browserNavigateInputSchema>;

export const browserCreateTabInputSchema = z.object({
	workspaceId: z.string().min(1),
	url: z.string().optional(),
	path: z.string().optional(),
	activate: z.boolean().optional(),
});
export type BrowserCreateTabInput = z.infer<typeof browserCreateTabInputSchema>;

export const browserPresentationInputSchema = z.object({
	workspaceId: z.string().min(1),
	tabId: z.string().min(1),
	visible: z.boolean(),
	bounds: browserRectSchema.nullable(),
});
export type BrowserPresentationInput = z.infer<typeof browserPresentationInputSchema>;

export interface BrowserFrozenFrame {
	dataUrl: string;
	width: number;
	height: number;
	url: string;
}

export type BrowserHostEvent =
	| {
			type: "workspace-updated";
			snapshot: BrowserWorkspaceSnapshot;
	  }
	| {
			type: "tab-updated";
			tab: BrowserTabState;
	  }
	| {
			type: "reveal-requested";
			workspaceId: string;
			tabId: string;
	  };

export interface BuiltinBrowserApi {
	listTabs(workspaceId: string): Promise<BrowserWorkspaceSnapshot>;
	createTab(input: BrowserCreateTabInput): Promise<BrowserTabState>;
	closeTab(workspaceId: string, tabId: string): Promise<BrowserWorkspaceSnapshot>;
	selectTab(workspaceId: string, tabId: string): Promise<BrowserTabState | null>;
	navigate(input: BrowserNavigateInput): Promise<BrowserTabState | null>;
	action(workspaceId: string, tabId: string, action: BrowserNavigationAction): Promise<void>;
	setAudioMuted(workspaceId: string, tabId: string, muted: boolean): Promise<boolean>;
	openExternal(workspaceId: string, tabId: string): Promise<void>;
	setPresentation(input: BrowserPresentationInput): Promise<void>;
	hidePresentation(): Promise<void>;
	captureSnapshot(workspaceId: string, tabId: string): Promise<BrowserFrozenFrame | null>;
	onEvent(listener: (event: BrowserHostEvent) => void): () => void;
}
