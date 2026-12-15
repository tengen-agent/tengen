import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(desktop, "../..");
const desktopRequire = createRequire(join(desktop, "package.json"));
const repoRequire = createRequire(join(repo, "package.json"));
const playwrightRequire = createRequire(repoRequire.resolve("@playwright/cli/package.json"));
const { _electron: electron } = playwrightRequire("playwright");

async function conversationWindow(application) {
	const page = await application.firstWindow();
	// Runner 的工作区和窗口边框可能压缩原生窗口；固定 CSS 视口，确保打开 420px 面板后仍为 820px。
	await page.setViewportSize({ width: 1240, height: 860 });
	assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [1240, 860]);
	return page;
}

async function contentGeometry(page) {
	return page.evaluate(() => {
		const list = document.querySelector('[data-message-feed-layout-part="list"]').getBoundingClientRect();
		const composer = document.querySelector('textarea[aria-label="Composer"]').getBoundingClientRect();
		const status = document.querySelector('[aria-label="Status"]')?.getBoundingClientRect();
		const terminal = document.querySelector('[aria-label="Terminal"]').getBoundingClientRect();
		return {
			list: list.width,
			composer: composer.width,
			status: status?.width,
			centerDifference: (list.left + list.width / 2) - (composer.left + composer.width / 2),
			terminal: terminal.width,
		};
	});
}

async function assertBand(page, width) {
	const geometry = await contentGeometry(page);
	assert.equal(geometry.list, width);
	assert.equal(geometry.composer, width);
	if (geometry.status !== undefined) assert.equal(geometry.status, width);
	assert.ok(Math.abs(geometry.centerDifference) <= 1, `List and composer must share their center: ${JSON.stringify(geometry)}`);
	assert.ok(geometry.terminal > width);
}

async function drag(page, side, delta) {
	const handle = page.getByRole("separator", { name: `Resize conversation content (${side})` });
	const box = await handle.boundingBox();
	assert.ok(box);
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + delta, y, { steps: 5 });
	await page.mouse.up();
}

async function viewPosition(page) {
	return page.locator("[data-virtuoso-scroller]").evaluate((element) => {
		const viewport = element.getBoundingClientRect();
		const visible = Array.from(element.querySelectorAll("[data-item-index]"))
			.find((row) => row.getBoundingClientRect().bottom > viewport.top);
		return { index: Number(visible?.getAttribute("data-index")), bottom: element.scrollHeight - element.clientHeight - element.scrollTop };
	});
}

test("Electron: resize an open conversation, keep its history, temporarily compress it and restore the preference", { timeout: 120_000 }, async () => {
	const directory = await mkdtemp(join(repo, ".conversation-width-"));
	let application;
	try {
		const entry = join(directory, "index.html");
		await writeFile(entry, '<!doctype html><div id="root"></div><script type="module" src="/apps/desktop/e2e/fixtures/conversation-content-width.tsx"></script>');
		await build({
			configFile: false, root: repo, logLevel: "error", base: "./", plugins: [tailwindcss()],
			resolve: { alias: { "@shared": join(desktop, "src/renderer/shared") } },
			oxc: { jsx: { runtime: "automatic" } },
			build: { outDir: join(directory, "dist"), rolldownOptions: { input: entry } },
		});
		const main = join(directory, "main.cjs");
		await writeFile(main, `const {app,BrowserWindow}=require('electron');
app.setPath('userData',${JSON.stringify(join(directory, "profile"))});
app.whenReady().then(()=>{const window=new BrowserWindow({show:false,width:1024,height:720,useContentSize:true,webPreferences:{sandbox:true}});window.loadFile(${JSON.stringify(join(directory, "dist", directory.slice(repo.length + 1), "index.html"))});});`);
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const launch = () => electron.launch({ executablePath: desktopRequire("electron"), args: ["--force-device-scale-factor=1", main], env });
		application = await launch();
		const page = await conversationWindow(application);
		page.setDefaultTimeout(10_000);
		const handle = page.getByRole("separator", { name: "Resize conversation content (right)" });
		const scroller = page.locator("[data-virtuoso-scroller]");
		await handle.waitFor();
		await page.getByRole("button", { name: "Suggested reply" }).waitFor();
		await assertBand(page, 768);
		await drag(page, "right", 88);
		assert.equal(await handle.getAttribute("aria-valuenow"), "944");
		await assertBand(page, 944);
		await scroller.evaluate((element) => {
			window.originalScrollerForTest = element;
		});
		await page.waitForFunction(() => {
			const el = document.querySelector("[data-virtuoso-scroller]");
			return el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
		});
		await scroller.hover();
		await page.mouse.wheel(0, -1550);
		await page.waitForFunction(() => {
			const el = document.querySelector("[data-virtuoso-scroller]");
			return el.scrollHeight - el.clientHeight - el.scrollTop > 1000;
		});
		const beforeDrag = await viewPosition(page);
		await drag(page, "left", 32);
		await assertBand(page, 880);
		assert.equal(await scroller.evaluate((element) => window.originalScrollerForTest === element), true);
		const afterDrag = await viewPosition(page);
		assert.ok(afterDrag.bottom > 500);
		assert.ok(Math.abs(afterDrag.index - beforeDrag.index) <= 2, "Resizing must keep the user near the same message");

		const panel = page.getByRole("button", { name: "Toggle activity panel" });
		await panel.click();
		await page.waitForFunction(() => document.querySelector('[role="separator"]').getAttribute("aria-valuenow") === "756");
		await assertBand(page, 756);
		assert.equal((await contentGeometry(page)).terminal, 820);
		await panel.click();
		await page.waitForFunction(() => document.querySelector('[role="separator"]').getAttribute("aria-valuenow") === "880");
		await assertBand(page, 880);

		const beforeSwitch = await viewPosition(page);
		const switchSession = page.getByRole("button", { name: "Switch session" });
		await switchSession.click();
		await handle.press("ArrowRight");
		await switchSession.click();
		await page.getByRole("article", { name: `Message ${beforeSwitch.index + 1}`, exact: true }).waitFor();
		await assertBand(page, 896);
		assert.ok((await viewPosition(page)).bottom > 500, "Returning at another width must not open at the tail");
		await switchSession.click();
		await panel.click();
		await page.setViewportSize({ width: 940, height: 860 });
		await page.waitForFunction(() => {
			const el = document.querySelector("[data-virtuoso-scroller]");
			return el.clientWidth < 540 && el.scrollTop > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
		});
		const tick = page.getByRole("button", { name: "Jump to Explain this change" });
		const tickBox = await tick.boundingBox();
		const answer = await page.getByRole("article", { name: "Answer" }).boundingBox();
		assert.ok(tickBox && answer && tickBox.x + tickBox.width <= answer.x, "The rail must stay beside the narrow answer");
		await tick.click();
		await page.waitForFunction(() => document.querySelector("[data-virtuoso-scroller]").scrollTop <= 2);
		const question = await page.getByRole("article", { name: "Question" }).boundingBox();
		const viewport = await scroller.boundingBox();
		assert.ok(question && viewport && question.y >= viewport.y + 52 && question.y + question.height <= viewport.y + viewport.height);

		await application.close();
		application = await launch();
		const reopened = await conversationWindow(application);
		const reopenedHandle = reopened.getByRole("separator", { name: "Resize conversation content (right)" });
		await reopenedHandle.waitFor();
		await assertBand(reopened, 896);
		await reopenedHandle.dblclick();
		await assertBand(reopened, 768);
	} finally {
		try { await application?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
	}
});
