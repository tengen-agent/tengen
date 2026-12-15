import { createRootRoute, createRoute, createRouter, createHashHistory, redirect } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { InitialRoutePaint } from "./root-layout/InitialRoutePaint";
import { lazyRoutePage } from "./root-layout/lazy-route-page";
import { RouteContentLoadingView } from "@tengen-agent/theme-ui/app/RouteContentLoadingView";
import { RootLayout } from "./App";
import {
	loadAbilitiesManagePage,
	loadAbilitiesPage,
	loadAgentCenterPage,
	loadAutomationPage,
	loadBatchTasksPage,
	loadChatPage,
	loadKnowledgeBasePage,
	loadNewSessionPage,
	loadPluginWorkspaceViewRoute,
} from "./route-page-loaders";
import { parseWorkspaceViewRef } from "./domains/plugins/runtime/workspace-view-registry";
import { RouteErrorPage } from "./shared/components/RouteErrorPage";
import { openSettingsModal } from "./shared/store/atoms";

import {
	PLUGIN_HOSTED_ROUTE_PATH,
	THEME_HOSTED_ROUTE_PATH,
} from "./shared/hosted-routes/hosted-route-descriptors";

function RouteErrorWithPaint(props: ErrorComponentProps): JSX.Element {
	return <><RouteErrorPage {...props} /><InitialRoutePaint /></>;
}

const ChatPage = lazyRoutePage(loadChatPage);
const NewSessionPage = lazyRoutePage(loadNewSessionPage);
const SessionViewerPage = lazyRoutePage(async () => ({
	default: (await import("./domains/conversation/components/SessionViewerPage")).SessionViewerPage,
}));
const AutomationPage = lazyRoutePage(loadAutomationPage);
const BatchTasksPage = lazyRoutePage(loadBatchTasksPage);
const AbilitiesPage = lazyRoutePage(loadAbilitiesPage);
const AbilitiesManagePage = lazyRoutePage(loadAbilitiesManagePage);
const AgentCenterPage = lazyRoutePage(loadAgentCenterPage);
const TeamChatPage = lazyRoutePage(async () => ({
	default: (await import("./domains/conversation/connectors/team/TeamChatPage")).TeamChatPage,
}));
const ProjectDetailPage = lazyRoutePage(async () => ({
	default: (await import("./domains/project/components/ProjectDetailPage")).ProjectDetailPage,
}));
const KnowledgeBasePage = lazyRoutePage(loadKnowledgeBasePage);
const KnowledgeBaseListPage = lazyRoutePage(async () => ({
	default: (await import("./domains/knowledge-base/components/KnowledgeBaseListPage")).KnowledgeBaseListPage,
}));
const PluginWorkspaceViewRoute = lazyRoutePage(loadPluginWorkspaceViewRoute);
const ThemePageRoute = lazyRoutePage(async () => ({
	default: (await import("./shared/theme/pages/ThemePageRoute")).ThemePageRoute,
}));

const rootRoute = createRootRoute({
	component: RootLayout,
});

const indexRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/",
	component: ChatPage,
});

/** 设置 / 自动化 / 批量任务不显示切页骨架：pending 期间留空白，内容就绪后直出。 */
const NoPendingComponent = (): null => null;

const automationRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/automation",
	component: AutomationPage,
	pendingComponent: NoPendingComponent,
});

const batchTasksRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/batch-tasks",
	component: BatchTasksPage,
	pendingComponent: NoPendingComponent,
});

/**
 * 能力详情是页内右侧抽屉，由来源感知的 `?detail=<catalog-id>` 驱动（返回键即关闭）。
 * `?q=` 是外部深链带进来的搜索词初值，`?scope=` 是落地时选中的分区（Command Menu
 * 用它把「已装能力」送进「我的」而不是「发现」）。两者只作为初值播种，之后由页面
 * 自身状态接管，不做双向同步。
 */
const abilitiesRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/abilities",
	component: AbilitiesPage,
	validateSearch: (search: Record<string, unknown>) => ({
		...(typeof search.detail === "string" ? { detail: search.detail } : {}),
		...(typeof search.q === "string" && search.q ? { q: search.q } : {}),
		...(search.scope === "mine" || search.scope === "discover" ? { scope: search.scope } : {}),
	}),
	beforeLoad: ({ search }) => {
		// 兼容旧深链（如 Command Menu 传 `?scope=mine`）：统一导向能力管理页。
		if (search.scope === "mine") {
			throw redirect({
				to: "/abilities/manage",
				search: {
					...(search.q ? { q: search.q } : {}),
					...(search.detail ? { detail: search.detail } : {}),
				},
				replace: true,
			});
		}
	},
});

const abilitiesManageRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/abilities/manage",
	component: AbilitiesManagePage,
	validateSearch: (search: Record<string, unknown>) => ({
		...(search.tab === "skills" || search.tab === "plugins" || search.tab === "mcp" || search.tab === "subagents"
			? { tab: search.tab }
			: {}),
		...(typeof search.project === "string" && search.project ? { project: search.project } : {}),
		...(typeof search.q === "string" && search.q ? { q: search.q } : {}),
		...(typeof search.detail === "string" ? { detail: search.detail } : {}),
	}),
});

const agentCenterRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agents",
	component: AgentCenterPage,
	pendingComponent: NoPendingComponent,
	// 智能体档案与团队设置都是抽屉，用 search 驱动，Esc 与返回键即关闭。
	validateSearch: (search: Record<string, unknown>) => ({
		...(typeof search.agent === "string" ? { agent: search.agent } : {}),
		...(typeof search.team === "string" ? { team: search.team } : {}),
	}),
});

/** 旧的团队列表页已并入智能体中心，深链保持可用。 */
const teamListRedirectRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agent-teams",
	beforeLoad: () => {
		throw redirect({ to: "/agents", replace: true });
	},
});

const teamChatRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agent-teams/$teamId",
	component: TeamChatPage,
	pendingComponent: NoPendingComponent,
});

const teamSessionRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agent-teams/$teamId/sessions/$sessionId",
	component: TeamChatPage,
	pendingComponent: NoPendingComponent,
});

const teamNewSessionRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agent-teams/$teamId/new",
	beforeLoad: ({ params }) => {
		throw redirect({ to: "/new-session", search: { target: `team:${params.teamId}` } });
	},
});

const teamMemberSessionRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agent-teams/$teamId/sessions/$sessionId/members/$memberId",
	component: TeamChatPage,
	pendingComponent: NoPendingComponent,
});

/** 团队设置已改为智能体中心的抽屉，深链保持可用。 */
const teamSettingsRedirectRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/agent-teams/$teamId/settings",
	beforeLoad: ({ params }) => {
		throw redirect({ to: "/agents", search: { team: params.teamId }, replace: true });
	},
});

/** 旧深链：曾经的独立详情页改为能力页抽屉。 */
const abilityDetailRedirectRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/abilities/$type/$slug",
	beforeLoad: ({ params }) => {
		throw redirect({
			to: "/abilities",
			search: { detail: `${params.type}:${params.slug}` },
			replace: true,
		});
	},
});

/** 旧深链：/skills 一律并入能力页（ADR-0049）。 */
const skillsRedirectRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/skills",
	beforeLoad: () => {
		throw redirect({ to: "/abilities", replace: true });
	},
});

const pluginsRedirectRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/plugins",
	beforeLoad: () => {
		throw redirect({ to: "/abilities", replace: true });
	},
});

const knowledgeRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/knowledge",
	component: KnowledgeBasePage,
});

const knowledgeListRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/knowledge/all",
	component: KnowledgeBaseListPage,
});

/**
 * 记录最近一次非 `/settings` 的页面位置，供 `/settings/$tab` 路由兼容桥在拦截深链时
 * 保持底页路由不卸载（冷启动直接进入 `#/settings/...` 时回落根路由 `/`）。
 */
let lastNonSettingsLocation: { pathname: string; search: Record<string, unknown> } = {
	pathname: "/",
	search: {},
};

const settingsTabRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/settings/$tab",
	component: NoPendingComponent,
	pendingComponent: NoPendingComponent,
	validateSearch: (search: Record<string, unknown>) => {
		const section = typeof search.section === "string" ? search.section : undefined;
		const h2 = typeof search.h2 === "string" ? search.h2 : undefined;
		const nav = typeof search.nav === "string" ? search.nav : undefined;
		const view = typeof search.view === "string" ? search.view : undefined;
		return {
			...(section ? { section } : {}),
			...(h2 ? { h2 } : {}),
			...(nav ? { nav } : {}),
			...(view ? { view } : {}),
		};
	},
	beforeLoad: ({ params, search }) => {
		const section = search.section ?? search.h2;
		// 旧 MCP 设置深链统一导向能力页（ADR-0049）。
		if (params.tab === "mcp" || section?.startsWith("mcp-")) {
			throw redirect({ to: "/abilities", replace: true });
		}
		// 旧插件内嵌设置深链（/settings/extensions?view=plugin/view）导向整页插件工作区路由。
		if (params.tab === "extensions") {
			const parsedView = search.view ? parseWorkspaceViewRef(search.view) : null;
			if (parsedView) {
				throw redirect({
					to: PLUGIN_HOSTED_ROUTE_PATH,
					params: { pluginId: parsedView.pluginId, viewId: parsedView.viewId },
					replace: true,
				});
			}
			throw redirect({
				to: lastNonSettingsLocation.pathname as "/",
				search: lastNonSettingsLocation.search as never,
				replace: true,
			});
		}
		openSettingsModal({
			tab: params.tab,
			section,
			nav: search.nav ?? String(Date.now()),
		});
		throw redirect({
			to: lastNonSettingsLocation.pathname as "/",
			search: lastNonSettingsLocation.search as never,
			replace: true,
		});
	},
});

const projectDetailRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/project/$cwd",
	component: ProjectDetailPage,
});

const newSessionRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/new-session",
	validateSearch: (search: Record<string, unknown>) => ({
		...(typeof search.cwd === "string" ? { cwd: search.cwd } : {}),
		...(typeof search.target === "string" ? { target: search.target } : {}),
	}),
	component: NewSessionPage,
});

const legacyNewSessionRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/new-session/$cwd",
	beforeLoad: ({ params }) => {
		throw redirect({ to: "/new-session", search: { cwd: params.cwd } });
	},
});

const sessionViewerRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/viewer/$path",
	component: SessionViewerPage,
	validateSearch: (search: Record<string, unknown>) => ({
		...(search.origin === "subagent" ? { origin: "subagent" as const } : {}),
	}),
});

const themePageRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: THEME_HOSTED_ROUTE_PATH,
	component: ThemePageRoute,
});

/** 插件工作区视图整页路由（`/workspace/$pluginId/$viewId`）。 */
const pluginWorkspaceViewRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: PLUGIN_HOSTED_ROUTE_PATH,
	component: PluginWorkspaceViewRoute,
	pendingComponent: NoPendingComponent,
});

const routeTree = rootRoute.addChildren([
	indexRoute,
	automationRoute,
	batchTasksRoute,
	agentCenterRoute,
	teamListRedirectRoute,
	teamChatRoute,
	teamNewSessionRoute,
	teamSessionRoute,
	teamMemberSessionRoute,
	teamSettingsRedirectRoute,
	knowledgeRoute,
	knowledgeListRoute,
	abilitiesRoute,
	abilitiesManageRoute,
	abilityDetailRedirectRoute,
	skillsRedirectRoute,
	pluginsRedirectRoute,
	settingsTabRoute,
	projectDetailRoute,
	newSessionRoute,
	legacyNewSessionRoute,
	sessionViewerRoute,
	pluginWorkspaceViewRoute,
	themePageRoute,
]);

export const router = createRouter({
	routeTree,
	history: createHashHistory(),
	defaultNotFoundComponent: ChatPage,
	defaultErrorComponent: RouteErrorWithPaint,
	defaultPendingComponent: RouteContentLoadingView,
});

router.subscribe("onResolved", ({ toLocation }) => {
	if (!toLocation.pathname.startsWith("/settings")) {
		lastNonSettingsLocation = {
			pathname: toLocation.pathname,
			search: (toLocation.search ?? {}) as Record<string, unknown>,
		};
	}
});

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}
