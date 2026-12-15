import { lazy } from "react";
import { useTranslation } from "react-i18next";

import { useActivityTodoItems } from "../hooks/useTodoTabPanelModel";
import type { ActivityTabDefinition } from "../registry/types";

const TodoTabPanel = lazy(() =>
	import("../components/TodoTabPanel").then((module) => ({ default: module.TodoTabPanel })),
);

function TodoActivityTab(): JSX.Element {
	return <TodoTabPanel />;
}

export const todoTabDefinition: ActivityTabDefinition = {
	id: "todo",
	order: 20,
	removable: true,
	source: "builtin",
	useMeta: () => {
		const { t } = useTranslation("chat");
		const todoItems = useActivityTodoItems();
		if (todoItems.length === 0) return null;
		const done = todoItems.filter((item) => item.status === "done").length;
		return {
			label: t("activityPanel.tabs.todo"),
			icon: "icon-[mdi--checkbox-marked-circle-outline]",
			badge: todoItems.length - done || undefined,
		};
	},
	component: TodoActivityTab,
};
