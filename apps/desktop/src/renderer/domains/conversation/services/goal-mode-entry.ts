import { goalStateBySessionAtom } from "@shared/store/atoms";
import type { getDefaultStore } from "jotai";

/** 仅观察提交所在会话。命令可能等到整轮结束才返回，事件中的新状态（包括清除）优先。 */
export function watchGoalChange(
	store: ReturnType<typeof getDefaultStore>,
	runtimeId: string,
	onChanged: () => void,
): () => void {
	const before = store.get(goalStateBySessionAtom)[runtimeId];
	const dispose = store.sub(goalStateBySessionAtom, () => {
		if (store.get(goalStateBySessionAtom)[runtimeId] === before) return;
		dispose();
		onChanged();
	});
	return dispose;
}
