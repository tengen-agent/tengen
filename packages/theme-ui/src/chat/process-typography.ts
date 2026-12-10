/**
 * 执行过程（阶段组、工具行、思考）的文字层级，过程相关视图统一从这里取，不各写一份。
 *
 * 字号统一取执行过程基准字号 12px：它在 `data-font-scope="process"` 下随「执行过程字号」设置缩放，
 * 设置里选多大，过程文字就是多大。层级只靠颜色深浅区分，不再用 11px 这类更小的字号或
 * /40、/55 这种很低的透明度——深色背景上那些文字对比度不到 3:1，看不清。
 *
 * 深色主题下对 --background 的对比度：emphasis ≈ 9:1，primary ≈ 5.7:1，secondary ≈ 4.1:1（最浅也不低于 4:1）。
 * 对话正文用 --foreground（≈ 13.7:1）且默认 14px，过程整体仍比正文低一档，不抢正文的视线。
 * 图标、箭头、竖线是装饰，不承载文字信息，可以更淡。
 */
export const PROCESS_TEXT_SIZE = "text-[12px]";

export const PROCESS_TEXT_TONE = {
	/** 行内动作名（执行命令、搜索）这类需要先被扫到的词。 */
	emphasis: "text-foreground/80",
	/** 阶段标题、工具行说明、思考正文：过程的主要可读内容。 */
	primary: "text-muted-foreground",
	/** 耗时、计数、行数等补充信息。 */
	secondary: "text-muted-foreground/80",
} as const;

/**
 * 工具行与思考行的三个位置：标题（执行命令、读取、思考）→ 第二位置 → 第三位置，视觉依次减弱。
 *
 * 样式跟着位置走，不跟着内容走：有调用描述时描述在第二位置、文件名/命令/摘要在第三位置；
 * 没有描述时文件名/命令/思考摘要就在第二位置，用第二位置的样式。字体跟着内容走：
 * 命令与匹配模式不论落在哪个位置都用等宽字体（见各部件的 `code`）。
 *
 * 第三位置比第二位置（--muted-foreground，≈ 5.7:1）略淡，深色背景下 ≈ 4.8:1；颜色由 theme-ui 的
 * `.process-row-secondary-text` 给出。最多占 35% 宽度，窄窗口时隐藏，第二位置始终可见。
 */
export type ProcessRowSlot = "title" | "detail" | "secondary";

const PROCESS_ROW_SLOT_CLASS: Record<ProcessRowSlot, string> = {
	title: `shrink-0 font-medium ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.emphasis}`,
	detail: `min-w-0 truncate ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.primary}`,
	secondary: `hidden min-w-0 max-w-[35%] truncate sm:inline ${PROCESS_TEXT_SIZE} process-row-secondary-text`,
};

/** 某个位置的类名；`code` 为命令、匹配模式这类内容加等宽字体。 */
export function processRowSlotClassName(slot: ProcessRowSlot, code = false, className?: string): string {
	return `${PROCESS_ROW_SLOT_CLASS[slot]}${code ? " font-mono" : ""}${className ? ` ${className}` : ""}`;
}

/** 状态与类型图标。 */
export const PROCESS_ICON_TONE = "text-muted-foreground/60";
/** 展开箭头。 */
export const PROCESS_CHEVRON_TONE = "text-muted-foreground/50";
