import { createRoot } from "react-dom/client";
import { AskUserQuestionView } from "@tengen-agent/theme-ui/chat/AskUserQuestionView";
import { ProcessSummaryChips } from "@tengen-agent/theme-ui/chat/AssistantMessageView";
import { BashTerminal } from "@tengen-agent/theme-ui/chat/BashTerminalCard";
import { DiffPreviewView } from "@tengen-agent/theme-ui/chat/EditDiffView";
import { KbListTagsView } from "@tengen-agent/theme-ui/chat/KnowledgeToolViews";
import { ToolCallGroupView } from "@tengen-agent/theme-ui/chat/MessageBlockSegmentsView";
import { ToolCall } from "@tengen-agent/theme-ui/chat/ToolCallBlockView";
import { SettingsAssistBadgeView } from "@tengen-agent/theme-ui/chat/UserMessageView";
import { MarkdownContent, thinkingMarkdownDefinition } from "@tengen-agent/theme-ui/markdown";
import type { InlineTokenAnnotation, MarkdownHost } from "@tengen-agent/theme-ui/markdown";
import { PlanStatusBadge } from "../src/renderer/shared/components/PlanStatusBadge";
import { MessageThumbnail } from "../src/renderer/domains/conversation/components/message-list/MessageThumbnail";
import "@renderer/styles.css";

/** Deterministic site icon, so the resolved branch never touches the network. */
const SITE_ICON =
	"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' fill='%2344cc44'/%3E%3C/svg%3E";

function hostWith(favicon: MarkdownHost["favicon"]): MarkdownHost {
	return {
		openHtml: async () => () => {},
		renderMermaid: async () => "",
		favicon,
		resolveImage: async (source) => source,
		copyImage: async () => {},
		saveImage: async () => {},
		openImage: () => {},
	};
}

const labels = { copy: "Copy", copied: "Copied" };
const text = "百度首页链接：[百度](https://www.baidu.com/) 与 [另一个页面](https://www.example.com/)";
const fileLinks = [
	"**查看** updater.e2e.ts 后继续。",
	"**查看** [updater.e2e.ts](/project/updater.e2e.ts) 后继续。",
	"- [quality-gates-and-a-very-long-test-filename.test.mjs](/project/quality-gates.test.mjs)",
].join("\n\n");
const shortRows = [
	"**查看** 标签 后。",
	"**查看** [文件](/project/test.md) 后。",
	"**查看** [网页](https://example.test/) 后。",
];
const longLabel = "an-extraordinarily-long-resource-title-that-does-not-fit-in-one-line";
const tokenRows = ["@file", "@folder", "@image", "@skill", "@connector", "@member"].map(
	(token) => `**查看** ${token} 后。`,
);
const mixedText = [...shortRows, ...tokenRows, `- [${longLabel}](https://example.test/long)`, "- @long"].join("\n\n");
const token = (text: string) => {
	const start = mixedText.indexOf(text);
	return { text, start, end: start + text.length };
};
const annotations: InlineTokenAnnotation[] = [
	{ ...token("@file"), kind: "file", path: "/project/文件" },
	{ ...token("@folder"), kind: "file", path: "/project/目录", isDirectory: true },
	{ ...token("@image"), kind: "image", path: "/project/image.png" },
	{ ...token("@skill"), kind: "skill", name: "skill" },
	{ ...token("@connector"), kind: "connector", name: "connector" },
	{ ...token("@member"), kind: "member", participantId: "member", handle: "member" },
	{ ...token("@long"), kind: "file", path: `/project/${longLabel}` },
];
const inlineTokens = {
	parse: () => [],
	annotations,
	getImageLabel: () => "图 1",
	getSkill: () => ({ label: "技能" }),
	getConnector: () => ({ label: "连接器", iconUrl: SITE_ICON }),
	getMember: () => ({ label: "成员", avatar: SITE_ICON }),
};
const fileProps = {
	getFileIconClass: () => "icon-[mdi--file-document-outline]",
	onOpenFile: () => {},
	onOpenUrl: () => {},
};

/**
 * Two rows of the same link badges: `has-icon` resolves a site icon, `no-icon` keeps the
 * generic globe fallback. Chat and file previews share this leaf renderer.
 */
const root = document.createElement("div");
root.id = "host";
root.setAttribute("data-mode", "dark");
root.style.width = "520px";
root.style.padding = "16px";
document.body.style.margin = "0";
document.body.style.background = "rgb(20, 22, 30)";
document.body.append(root);
createRoot(root).render(
	<div>
		<div id="has-icon">
			<MarkdownContent
				host={hostWith(async () => SITE_ICON)}
				text={text}
				theme="dark"
				labels={labels}
				getFileIconClass={() => "icon-[mdi--file-document-outline]"}
				onOpenFile={() => {}}
				onOpenUrl={() => {}}
			/>
		</div>
		<div id="no-icon">
			<MarkdownContent
				host={hostWith(async () => null)}
				text={text}
				theme="dark"
				labels={labels}
				getFileIconClass={() => "icon-[mdi--file-document-outline]"}
				onOpenFile={() => {}}
				onOpenUrl={() => {}}
			/>
		</div>
		<div id="file-links">
			<MarkdownContent text={fileLinks} theme="dark" labels={labels} {...fileProps} />
		</div>
		<section id="mixed-prose">
			<MarkdownContent text={mixedText} theme="dark" labels={labels} inlineTokens={inlineTokens} {...fileProps} />
		</section>
		<section id="process-prose" data-font-scope="process">
			<MarkdownContent
				text={shortRows.join("\n\n")}
				theme="dark"
				labels={labels}
				definition={thinkingMarkdownDefinition}
				{...fileProps}
			/>
		</section>
		<section id="detail-badges">
			<ProcessSummaryChips chips={[
				{ kind: "skill", label: "Skill summary" },
				{ kind: "mcp", label: "MCP summary" },
				{ kind: "error", label: "1 issue" },
				{ kind: "more", label: "+2" },
			]} />
			<ToolCallGroupView blockCount={3} summary="Inspect files" allDone>
				<ToolCall.SkillBadge>Tool skill</ToolCall.SkillBadge>
				<ToolCall.Server>Tool server</ToolCall.Server>
			</ToolCallGroupView>
			<KbListTagsView emptyLabel="Empty" tagCountLabel="Tags" tags={[{ tag: "Knowledge topic", count: 1 }]} />
			<SettingsAssistBadgeView label="Settings context" />
			<PlanStatusBadge tone="approved" label="Plan approved" className="conversation-detail-badge" />
			<MessageThumbnail src={SITE_ICON} alt="Image" title="Image" badge="Image 1" onOpen={() => {}} />
			<BashTerminal.Root command="test" result="failure" status="error" headerLabel="Terminal" labels={{
				meta: "Meta", metaDescription: "Details", executing: "Running", outputErrorBadge: "Terminal error",
			}}>
				<BashTerminal.Result />
			</BashTerminal.Root>
			<DiffPreviewView lines={[]} modeBadge="Block edit" statsAdded={4} statsRemoved={1} netLabel="Net 3" />
			<AskUserQuestionView
				toolCallId="question"
				questions={[{ header: "Preferences", question: "Choose", options: [{ label: "A", badges: ["Suggested"] }] }]}
				cancelled={false}
				answersByQuestion={new Map()}
				labels={{ defaultQuestionLabel: String, cancelledMessage: "Cancelled" }}
			/>
		</section>
	</div>,
);
