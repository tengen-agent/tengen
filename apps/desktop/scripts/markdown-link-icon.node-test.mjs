import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "vite";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(desktop, "package.json"));
const buildCache = join(desktop, "node_modules");
const playwrightRequire = createRequire(require.resolve("@playwright/cli/package.json"));
const { chromium } = playwrightRequire("playwright");

/**
 * 聊天里的网页链接徽标在 label 前放一个站点图标。真浏览器 + 真实 Tailwind 产物：
 * 取到 favicon 与退回通用地球图标这两种状态必须占同一个盒、并与 label 共享垂直中心。
 * 同时验证文件标签不会撑高正文行距。jsdom 没有真实布局，使用隔离的浏览器测量。
 */
test("Conversation badges match within prose and tool cards without expanding text lines", { timeout: 60_000 }, async () => {
	const directory = await mkdtemp(join(buildCache, ".tengen-markdown-link-icon-"));
	let server;
	let browser;
	try {
		await build({
			configFile: false,
			root: desktop,
			logLevel: "error",
			define: { "process.env.NODE_ENV": '"production"' },
			plugins: [
				(await import(pathToFileURL(require.resolve("@tailwindcss/vite")).href)).default(),
				(await import(pathToFileURL(require.resolve("@vitejs/plugin-react")).href)).default(),
			],
			resolve: { alias: [{ find: "@renderer", replacement: join(desktop, "src/renderer") }] },
			build: {
				outDir: directory,
				emptyOutDir: false,
				lib: {
					entry: join(desktop, "scripts/markdown-link-icon.fixture.tsx"),
					formats: ["es"],
					fileName: "fixture",
				},
			},
		});

		server = createServer(async (request, response) => {
			const pathname = new URL(request.url, "http://localhost").pathname;
			if (pathname === "/") {
				response.setHeader("Content-Type", "text/html");
				response.end(
					'<!doctype html><html data-mode="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><script type="module" src="/fixture.js"></script></body></html>',
				);
				return;
			}
			const path = resolve(directory, `.${pathname}`);
			if (!path.startsWith(directory + sep)) return response.writeHead(403).end();
			try {
				await stat(path);
				response.setHeader("Content-Type", extname(path) === ".css" ? "text/css" : "text/javascript");
				response.end(await readFile(path));
			} catch {
				response.writeHead(404).end();
			}
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		browser = await chromium.launch({ headless: true, channel: process.env.TENGEN_TEST_BROWSER || undefined });
		const page = await browser.newPage();
		await page.route("**/*", (route) =>
			new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
		);
		await page.goto(`http://127.0.0.1:${server.address().port}`);
		await page.locator("#no-icon a").first().waitFor();
		await page.waitForFunction(() => {
			const images = [...document.querySelectorAll("#has-icon img")];
			return images.length === 2 && images.every((image) => image.naturalWidth > 0);
		});

		const rows = await page.evaluate(() =>
			["has-icon", "no-icon"].flatMap((section) =>
				[...document.querySelectorAll(`#${section} a`)].map((link) => {
					const box = (element) => {
						const rect = element.getBoundingClientRect();
						return { top: rect.top, height: rect.height, center: rect.top + rect.height / 2 };
					};
					const icon = link.querySelector("span[aria-hidden]");
					return {
						section,
						label: link.querySelector("span.truncate").textContent,
						hasFavicon: icon.querySelector("img") !== null,
						icon: box(icon),
						labelBox: box(link.querySelector("span.truncate")),
						badge: box(link),
						fontSize: Number.parseFloat(getComputedStyle(link).fontSize),
					};
				}),
			),
		);

		assert.equal(rows.length, 4, "两种图标状态都要渲染两条链接");
		assert.deepEqual(
			rows.map(({ section, hasFavicon }) => [section, hasFavicon]),
			[
				["has-icon", true],
				["has-icon", true],
				["no-icon", false],
				["no-icon", false],
			],
			"退回通用图标的那一行不应该渲染站点图标图片",
		);
		for (const row of rows) {
			const where = `${row.section} "${row.label}"`;
			const drift = Math.abs(row.icon.center - row.labelBox.center);
			assert.ok(
				drift <= 1,
				`${where}: 图标中心与文字中心相差 ${drift.toFixed(2)}px（图标 ${row.icon.top.toFixed(2)}+${row.icon.height}，文字 ${row.labelBox.top.toFixed(2)}+${row.labelBox.height}）`,
			);
			assert.ok(Math.abs(row.icon.height - row.fontSize) < 0.1, `${where}: 图标跟随标签字号`);
			assert.ok(
				row.icon.top >= row.badge.top && row.icon.top + row.icon.height <= row.badge.top + row.badge.height,
				`${where}: 图标不应溢出徽标`,
			);
		}
		const differences = [];
		for (const { width, zoom, processScale } of [
			{ width: 520, zoom: 1, processScale: 0.85 },
			{ width: 190, zoom: 1.25, processScale: 1.2 },
		]) {
			await page.locator("#host").evaluate(
				(host, { width, zoom }) => {
					host.style.width = `${width}px`;
					host.style.zoom = String(zoom);
				},
				{ width, zoom },
			);
			await page.locator("#process-prose").evaluate((process, scale) => {
				process.style.setProperty("--process-font-scale", String(scale));
			}, processScale);
			const fileLinks = page.locator("#file-links");
			const badge = fileLinks.getByRole("button", { name: "updater.e2e.ts" });
			const { badgeHeight, badgeCenter, textCenter, fontSize, proseFontSize, lineHeight } = await badge.evaluate((button) => {
				const paragraph = button.closest("p");
				const text = paragraph.querySelector("strong").getBoundingClientRect();
				const badge = button.getBoundingClientRect();
				return {
					badgeHeight: badge.height,
					badgeCenter: badge.top + badge.height / 2,
					textCenter: text.top + text.height / 2,
					fontSize: Number.parseFloat(getComputedStyle(button).fontSize),
					proseFontSize: Number.parseFloat(getComputedStyle(paragraph).fontSize),
					lineHeight: paragraph.getBoundingClientRect().height,
				};
			});
			const where = `width ${width}px, zoom ${zoom}`;
			const plainLineHeight = await fileLinks.locator("p").first().evaluate((p) => p.getBoundingClientRect().height);
			assert.ok(badgeHeight / zoom <= proseFontSize + 3, `${where}: badge height ${badgeHeight}px is taller than prose`);
			assert.ok(Math.abs(lineHeight - plainLineHeight) <= 1, `${where}: file badge expands the line height`);
			const drift = (badgeCenter - textCenter) / zoom;
			assert.ok(Math.abs(drift) <= 3, `${where}: file badge center differs from the text by ${drift.toFixed(2)}px`);
			assert.ok(fontSize < proseFontSize && fontSize >= proseFontSize * 0.8, `${where}: file label should be slightly smaller`);
			for (const [id, count] of [["mixed-prose", 8], ["process-prose", 2]]) {
				const layout = await page.locator(`#${id}`).evaluate((surface) => {
					const [plain, ...rows] = surface.querySelectorAll(".markdown-body > p");
					return {
						plainHeight: plain.getBoundingClientRect().height,
						badges: rows.map((row) => {
							const badge = row.querySelector("a, button, [data-inline-token]");
							const rect = badge.getBoundingClientRect();
							const text = row.querySelector("strong").getBoundingClientRect();
							return {
								label: badge.textContent,
								height: rect.height,
								lineHeight: row.getBoundingClientRect().height,
								drift: Math.abs(rect.top + rect.height / 2 - text.top - text.height / 2),
							};
						}),
					};
				});
				assert.equal(layout.badges.length, count, `${where} ${id}: every badge kind is rendered`);
				const fileHeight = layout.badges[0].height;
				for (const badge of layout.badges) {
					const label = `${where} ${id} ${badge.label}`;
					if (Math.abs(badge.height - fileHeight) > 1) {
						differences.push(`${label}: badge height ${badge.height}px differs from file badge ${fileHeight}px`);
					}
					if (Math.abs(badge.lineHeight - layout.plainHeight) > 1 || badge.drift / zoom > 3) {
						differences.push(`${label}: line ${badge.lineHeight}px vs plain ${layout.plainHeight}px, center drift ${badge.drift}px`);
					}
				}
			}
		}
		const longBadge = page.getByRole("button", { name: "quality-gates-and-a-very-long-test-filename.test.mjs" });
		assert.ok(
			await longBadge.evaluate((button) => {
				const row = button.closest("li").getBoundingClientRect();
				const label = button.lastElementChild;
				return (
					button.getBoundingClientRect().right <= row.right + 1 &&
					label.scrollWidth > label.clientWidth &&
					getComputedStyle(label).textOverflow === "ellipsis"
				);
			}),
			"long file names truncate without overflowing a narrow list",
		);
		const longRows = await page.locator("#mixed-prose li").evaluateAll((rows) => rows.map((row) => {
			const badge = row.querySelector("a, button");
			const label = badge.lastElementChild;
			return badge.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1 &&
				label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === "ellipsis";
		}));
		if (longRows.length !== 2 || longRows.some((fits) => !fits)) {
			differences.push("long website and reference labels must truncate inside the narrow list");
		}
		const detail = page.locator("#detail-badges");
		const toolGroup = detail.getByRole("button", { name: "3 Inspect files" });
		assert.equal(await toolGroup.getAttribute("aria-expanded"), "false");
		await toolGroup.click();
		await detail.getByText("Tool server", { exact: true }).waitFor({ state: "visible" });
		assert.equal(await toolGroup.getAttribute("aria-expanded"), "true");
		const detailLabels = [
			"Skill summary", "MCP summary", "1 issue", "+2", "Tool skill", "Tool server", "Knowledge topic",
			"Settings context", "Plan approved", "Image 1", "Terminal error", "Block edit", "Net 3", "Preferences", "Suggested",
		];
		const heights = await Promise.all(detailLabels.map((label) => detail.getByText(label, { exact: true }).evaluate(
			(label) => (label.closest(".conversation-detail-badge") ?? label).getBoundingClientRect().height,
		)));
		if (Math.max(...heights) - Math.min(...heights) > 1) {
			differences.push(`standalone badges must match: ${detailLabels.map((label, index) => `${label} ${heights[index]}px`).join(", ")}`);
		}
		await toolGroup.click();
		assert.equal(await toolGroup.getAttribute("aria-expanded"), "false");
		assert.equal(differences.length, 0, differences.join("\n"));
	} finally {
		await browser?.close();
		if (server) await new Promise((resolve) => server.close(resolve));
		assert.equal(dirname(directory), buildCache);
		assert.ok(basename(directory).startsWith(".tengen-markdown-link-icon-"));
		await rm(directory, { recursive: true, force: true });
	}
});
