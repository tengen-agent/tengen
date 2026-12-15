// @vitest-environment jsdom

import { createConversationUserMessage } from "@shared/conversation";
import { type InputSegment, segmentsToText } from "@shared/lib/input-tokens";
import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../hooks/useSkillTokenMeta", () => ({ useSkillTokenMeta: () => vi.fn() }));

import { UserMessage } from "./UserMessage";

beforeAll(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe(): void {}
			disconnect(): void {}
		},
	);
});
afterEach(cleanup);
afterAll(() => vi.unstubAllGlobals());

it("输入框里 Shift+Enter 敲的换行，发送后在气泡里仍是换行，行内图片胶囊照常显示", async () => {
	// 与输入框发送时的序列化一致：软换行以 `\n` 落在正文里。
	const inputSegments: InputSegment[] = [
		{ kind: "image", path: "C:/workspace/截图.png" },
		{ kind: "text", text: " 侧边栏没有显示进行中的状态。\n结合代码，分析上面的问题" },
	];
	render(
		<UserMessage
			message={createConversationUserMessage({
				id: "user-multiline",
				text: segmentsToText(inputSegments),
				inputSegments,
				attachments: [{ kind: "image", path: "C:/workspace/截图.png" }],
			})}
		/>,
	);

	const paragraph = (await screen.findByText(/侧边栏没有显示进行中的状态/)).closest("p");
	expect(paragraph).not.toBeNull();
	// 图片引用仍渲染成胶囊而不是裸路径，换行没有挤掉胶囊的区间定位。
	expect(paragraph?.textContent).not.toContain("C:/workspace");
	expect(paragraph?.querySelector('[title="截图.png"]')).not.toBeNull();
	expect(paragraph?.querySelectorAll("br")).toHaveLength(1);
	expect(paragraph?.textContent).toContain("状态。\n结合代码");
});
