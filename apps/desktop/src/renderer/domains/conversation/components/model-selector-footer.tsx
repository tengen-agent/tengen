import { createContext, useContext } from "react";

/**
 * 输入栏经它向里面的 ModelSelector 声明「处于当前可见输入栏」：
 * 有该上下文的模型选择器响应全局唤起快捷键（Ctrl/⌘+P）并在搜索栏右侧展示快捷键提示；
 * 设置页、表单弹窗等其他场景的模型选择器没有 Provider，不会抢快捷键。
 */
export interface ModelSelectorFooterValue {
	/** 输入栏当前是否可见可用；不可见时不响应唤起模型菜单的快捷键。 */
	readonly active: boolean;
}

const ModelSelectorFooterContext = createContext<ModelSelectorFooterValue | null>(null);

export const ModelSelectorFooterProvider = ModelSelectorFooterContext.Provider;

export function useModelSelectorFooter(): ModelSelectorFooterValue | null {
	return useContext(ModelSelectorFooterContext);
}
