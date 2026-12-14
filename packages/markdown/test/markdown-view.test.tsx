import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MarkdownView } from "../src/index.js";

it("按站点入口渲染 GFM 表格、高亮代码且不执行正文中的 HTML", () => {
	const content = [
		"| 标题 |",
		"| --- |",
		"| 内容 |",
		"",
		"```js",
		"const value = 1;",
		"```",
		"",
		"<script>alert(1)</script>",
	].join("\n");
	const html = renderToStaticMarkup(<MarkdownView content={content} />);
	expect(html).toContain("<th>标题</th>");
	expect(html).toContain("<td>内容</td>");
	expect(html).toContain('<span class="hljs-keyword">const</span>');
	expect(html).not.toContain("<script>");
	expect(html).toContain("&lt;script&gt;");
});
