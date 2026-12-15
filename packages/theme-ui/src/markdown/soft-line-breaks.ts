interface MdastNode {
	type: string;
	value?: string;
	children?: MdastNode[];
}

/** 链接文字渲染成单行徽标，不拆换行。 */
const SKIPPED_PARENTS = new Set(["link", "linkReference"]);

function splitSoftBreaks(node: MdastNode): void {
	if (!node.children || SKIPPED_PARENTS.has(node.type)) return;
	node.children = node.children.flatMap((child): MdastNode[] => {
		if (child.type !== "text" || !child.value?.includes("\n")) {
			splitSoftBreaks(child);
			return [child];
		}
		return child.value
			.split(/\r?\n/)
			.flatMap((line, index): MdastNode[] => [
				...(index > 0 ? [{ type: "break" }] : []),
				...(line ? [{ type: "text", value: line }] : []),
			]);
	});
}

/**
 * 把段内软换行（单个 `\n`）改成硬换行。CommonMark 默认把它渲染成空白，适合模型输出；
 * 用户在输入框里敲的换行则应原样显示。只改 `text` 节点，代码、公式等字面量不受影响。
 *
 * 拆出的节点不带 position，必须排在依赖源码 offset 的插件（行内 token 注释）之后。
 */
export function remarkSoftLineBreaks() {
	return splitSoftBreaks;
}
