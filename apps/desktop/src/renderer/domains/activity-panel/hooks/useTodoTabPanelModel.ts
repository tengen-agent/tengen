import { getTodoItemsForSession, todoItemsBySessionAtom } from "@shared/store/atoms";
import type { TodoItem } from "@shared/store/todo-atoms";
import type { TodoTabPanelViewLabels } from "@tengen-agent/theme-ui/activity";
import { useAtomValue } from "jotai";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useActivityPanelContext } from "../registry/context";
import { collectRuntimeItems } from "../services/runtime-scope";

export interface TodoTabPanelModel {
	items: readonly TodoItem[];
	emptyLabel: string;
	labels: TodoTabPanelViewLabels;
}

export function useActivityTodoItems(): readonly TodoItem[] {
	const todoMap = useAtomValue(todoItemsBySessionAtom);
	const {
		workspace: { runtimeIds },
		viewerTodos,
	} = useActivityPanelContext();
	return useMemo(
		() => viewerTodos ?? collectRuntimeItems(runtimeIds, (runtimeId) => getTodoItemsForSession(todoMap, runtimeId)),
		[todoMap, runtimeIds, viewerTodos],
	);
}

export function useTodoLabels(): TodoTabPanelViewLabels {
	const { t } = useTranslation("chat");
	return useMemo(
		(): TodoTabPanelViewLabels => ({
			headline: t("activityPanel.todo.headline"),
			allDone: t("activityPanel.todo.allDone"),
			progress: (done, total) => t("activityPanel.todo.progress", { done, total }),
			statusDone: t("activityPanel.todo.statusDone"),
			statusInProgress: t("activityPanel.todo.statusInProgress"),
			statusPending: t("activityPanel.todo.statusPending"),
		}),
		[t],
	);
}

export function useTodoTabPanelModel(): TodoTabPanelModel {
	const { t } = useTranslation("chat");
	const items = useActivityTodoItems();
	const labels = useTodoLabels();
	return { items, emptyLabel: t("activityPanel.todo.empty"), labels };
}
