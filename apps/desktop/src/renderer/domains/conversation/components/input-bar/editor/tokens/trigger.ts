import { $getSelection, $isRangeSelection, $isTextNode } from "lexical";

export interface TriggerAnchor {
	/** 触发符所在 TextNode 的 Lexical key。 */
	nodeKey: string;
	/** 触发符（`/` 或 `@`）在该 TextNode 内的起始字符偏移。 */
	startOffset: number;
}

export interface TriggerMatch {
	kind: "slash" | "at";
	/** 触发符之后已键入的过滤词。 */
	query: string;
	/** 含触发符本身的字符数，用于选中后回删。 */
	length: number;
	/** 文本触发的文档锚点，用于区分同一次触发的连续输入与新触发。 */
	anchor?: TriggerAnchor;
}

/** 光标前当前正在编辑的连续非空白片段。 */
const TRAILING_TOKEN_RE = /\S*$/;

/**
 * 句子级标点终止 `/` 过滤：避免正常中文/英文标点（如 `，。)`）后仍被当成命令查询。
 * 保留 `-`、`_`、`.`、`:` 以兼容技能名、别名与命名空间过滤。
 */
const SLASH_TERMINATOR_RE = /[,!?;()[\]{}"'<>，。！？；：、（）【】《》「」『』“”‘’—…·]/;

/** 常见邮箱保持为普通文本；显式在空白后输入 `@` 仍可搜索带点的 handle。 */
const EMAIL_LIKE_RE = /(?:^|\s)[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export function matchTrigger(textBeforeCaret: string): TriggerMatch | null {
	const tail = textBeforeCaret.match(TRAILING_TOKEN_RE)?.[0] ?? "";
	if (tail.length === 0) return null;

	// `/` 仅在行首、空白或行内 token 之后（即当前非空白片段首位）触发，
	// 避免 `鱼篓/背包`、`src/index.ts`、`2026/07/30`、`https://...` 等正文误触发。
	if (tail[0] === "/") {
		const query = tail.slice(1);
		if (query.includes("/") || SLASH_TERMINATOR_RE.test(query)) return null;
		return { kind: "slash", query, length: tail.length };
	}

	// `@` 保留已有文字后紧贴触发的能力（如 `请让@research`、`附上@src/file.ts`）。
	const atIndex = tail.indexOf("@");
	if (atIndex === -1) return null;
	const query = tail.slice(atIndex + 1);
	if (query.includes("@") || EMAIL_LIKE_RE.test(textBeforeCaret)) return null;
	return { kind: "at", query, length: query.length + 1 };
}

/** 读取光标前的触发词；光标不在文本节点里（例如紧贴 token）时返回 null。 */
export function $readTriggerBeforeCaret(): TriggerMatch | null {
	const selection = $getSelection();
	if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
	const node = selection.anchor.getNode();
	if (!$isTextNode(node)) return null;
	const offset = selection.anchor.offset;
	const match = matchTrigger(node.getTextContent().slice(0, offset));
	if (!match) return null;
	return {
		...match,
		anchor: {
			nodeKey: node.getKey(),
			startOffset: offset - match.length,
		},
	};
}

/** 删除光标前的触发词——面板选中后由 token 取代它。 */
export function $removeTriggerBeforeCaret(): void {
	const selection = $getSelection();
	if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
	const node = selection.anchor.getNode();
	if (!$isTextNode(node)) return;
	const offset = selection.anchor.offset;
	const trigger = matchTrigger(node.getTextContent().slice(0, offset));
	if (!trigger) return;
	node.spliceText(offset - trigger.length, trigger.length, "", true);
}
