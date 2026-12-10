// @vitest-environment jsdom

import { render, waitFor } from "@testing-library/react";
import { $createParagraphNode, $createTextNode, $getRoot, createEditor, type LexicalEditor } from "lexical";
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { $createSkillTokenNode, SkillTokenNode } from "../nodes";

const harness = vi.hoisted(() => ({ editor: null as LexicalEditor | null }));

vi.mock("@lexical/react/LexicalComposerContext", () => ({
	useLexicalComposerContext: () => {
		if (!harness.editor) throw new Error("TriggerPlugin test editor is not ready");
		return [harness.editor];
	},
}));

const { TriggerPlugin } = await import("./TriggerPlugin");

function replaceEditorText(text: string): string {
	const editor = harness.editor;
	if (!editor) throw new Error("TriggerPlugin test editor is not ready");
	let nodeKey = "";
	act(() => {
		editor.update(
			() => {
				const root = $getRoot();
				root.clear();
				const paragraph = $createParagraphNode();
				const textNode = $createTextNode(text);
				nodeKey = textNode.getKey();
				paragraph.append(textNode);
				root.append(paragraph);
				textNode.selectEnd();
			},
			{ discrete: true },
		);
	});
	return nodeKey;
}

describe("TriggerPlugin", () => {
	beforeEach(() => {
		harness.editor = createEditor({
			namespace: "trigger-plugin-test",
			nodes: [SkillTokenNode],
			onError: (error) => {
				throw error;
			},
		});
	});

	it("reports a complete @ query pasted after existing text in one editor update", async () => {
		const onTriggerChange = vi.fn();
		render(<TriggerPlugin onTriggerChange={onTriggerChange} />);

		const nodeKey = replaceEditorText("请让@research");

		await waitFor(() =>
			expect(onTriggerChange).toHaveBeenLastCalledWith({
				kind: "at",
				query: "research",
				length: 9,
				anchor: { nodeKey, startOffset: 2 },
			}),
		);
	});

	it("clears the panel for non-trigger text and reports the same query after it is pasted again", async () => {
		const onTriggerChange = vi.fn();
		render(<TriggerPlugin onTriggerChange={onTriggerChange} />);

		const firstKey = replaceEditorText("已有描述 /skill");
		await waitFor(() =>
			expect(onTriggerChange).toHaveBeenLastCalledWith({
				kind: "slash",
				query: "skill",
				length: 6,
				anchor: { nodeKey: firstKey, startOffset: 5 },
			}),
		);

		replaceEditorText("已有描述");
		await waitFor(() => expect(onTriggerChange).toHaveBeenLastCalledWith(null));

		const secondKey = replaceEditorText("已有描述 /skill");
		await waitFor(() =>
			expect(onTriggerChange).toHaveBeenLastCalledWith({
				kind: "slash",
				query: "skill",
				length: 6,
				anchor: { nodeKey: secondKey, startOffset: 5 },
			}),
		);
	});

	it("紧跟行内 skill token 之后直接输入 `/skill` 仍可触发命令面板", async () => {
		const onTriggerChange = vi.fn();
		render(<TriggerPlugin onTriggerChange={onTriggerChange} />);
		const editor = harness.editor;
		if (!editor) throw new Error("TriggerPlugin test editor is not ready");

		let textKey = "";
		act(() => {
			editor.update(
				() => {
					const root = $getRoot();
					root.clear();
					const paragraph = $createParagraphNode();
					const token = $createSkillTokenNode("demo-skill");
					const textNode = $createTextNode("/next");
					textKey = textNode.getKey();
					paragraph.append(token, textNode);
					root.append(paragraph);
					textNode.selectEnd();
				},
				{ discrete: true },
			);
		});

		await waitFor(() =>
			expect(onTriggerChange).toHaveBeenLastCalledWith({
				kind: "slash",
				query: "next",
				length: 5,
				anchor: { nodeKey: textKey, startOffset: 0 },
			}),
		);
	});

	it("同一文本节点存在两处相同 `/a` 时，光标切换位置会重新上报不同 startOffset", async () => {
		const onTriggerChange = vi.fn();
		render(<TriggerPlugin onTriggerChange={onTriggerChange} />);
		const editor = harness.editor;
		if (!editor) throw new Error("TriggerPlugin test editor is not ready");

		let textKey = "";
		act(() => {
			editor.update(
				() => {
					const root = $getRoot();
					root.clear();
					const paragraph = $createParagraphNode();
					const textNode = $createTextNode("/a /a");
					textKey = textNode.getKey();
					paragraph.append(textNode);
					root.append(paragraph);
					textNode.select(2, 2);
				},
				{ discrete: true },
			);
		});

		await waitFor(() =>
			expect(onTriggerChange).toHaveBeenLastCalledWith({
				kind: "slash",
				query: "a",
				length: 2,
				anchor: { nodeKey: textKey, startOffset: 0 },
			}),
		);

		act(() => {
			editor.update(
				() => {
					const root = $getRoot();
					const paragraph = root.getFirstChild();
					paragraph?.selectEnd();
				},
				{ discrete: true },
			);
		});

		await waitFor(() =>
			expect(onTriggerChange).toHaveBeenLastCalledWith({
				kind: "slash",
				query: "a",
				length: 2,
				anchor: { nodeKey: textKey, startOffset: 3 },
			}),
		);
	});

	it("does not open a panel when an email address or inline Chinese slash phrase is pasted", () => {
		const onTriggerChange = vi.fn();
		render(<TriggerPlugin onTriggerChange={onTriggerChange} />);

		replaceEditorText("联系 support@example.com");
		replaceEditorText("其他击杀的鱼苗进入鱼篓/背包，");

		expect(onTriggerChange).not.toHaveBeenCalled();
	});
});
