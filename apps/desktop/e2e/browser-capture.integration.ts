/** Standalone Electron integration: uses an isolated temporary profile, never a running Desktop. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { app, BrowserWindow, nativeImage } from "electron";
import { BrowserCaptureService } from "../src/main/browser-capture/capture-service.js";
import { BuiltinBrowserHost } from "../src/main/builtin-browser/browser-host.js";
import { frameBrowserScreenshot } from "../src/renderer/domains/activity-panel/services/capture-image.js";

async function run() {
	app.on("window-all-closed", () => {
		// Prevent default quit so finally block controls the exact process exit code.
	});
	const startedAt = Date.now();
	const logStep = (msg: string) => console.log(`[+${Date.now() - startedAt}ms] ${msg}`);
	const profile = await mkdtemp(join(tmpdir(), "tengen-browser-capture-"));
	app.setPath("userData", profile);
	let owner: BrowserWindow | undefined;
	let currentZoom = 1;
	let exitCode = 0;
	const host = new BuiltinBrowserHost({
		maxLiveBackgroundPanes: 2,
		getZoomFactor: () => currentZoom,
	});
	try {
		await app.whenReady();
		logStep("Electron ready");
		owner = new BrowserWindow({
			show: false,
			width: 960,
			height: 720,
			webPreferences: { webviewTag: false, contextIsolation: true, nodeIntegration: false },
		});
		await owner.loadURL("data:text/html,<html><body style='margin:0'></body></html>");
		host.setWindow(owner);

		const fixturesDir = join(profile, "fixtures");
		await mkdir(fixturesDir, { recursive: true });
		const htmlPathA = join(fixturesDir, "capture-fixture-a.html");
		const htmlPathB = join(fixturesDir, "capture-fixture-b.html");
		await writeFile(
			htmlPathA,
			`<html><body style="margin:0;height:2400px">
				<button id="save" style="position:absolute;left:40px;top:60px;width:160px;height:60px" onclick="document.body.dataset.clicked='yes'; console.log('clicked-save')">Save <span>changes</span></button>
				<input id="note" aria-label="Note" style="position:absolute;left:40px;top:140px;width:180px;height:32px" />
				<div id="scroller" style="position:absolute;left:300px;top:100px;width:200px;height:150px;overflow:auto"><div style="height:900px">Scroll me</div></div>
				<input type="password" value="SECRET_VALUE">
				<p hidden>HIDDEN_TEXT</p>
				<script>window.__pageToken = Math.random().toString(36).slice(2);</script>
			</body></html>`,
		);
		await writeFile(
			htmlPathB,
			`<html><body style="margin:0"><h1 id="title">Workspace B Page</h1></body></html>`,
		);

		const tabA = await host.createTab({ workspaceId: profile, path: htmlPathA, activate: true });
		host.setPresentation({
			workspaceId: profile,
			tabId: tabA.tabId,
			visible: true,
			bounds: { x: 0, y: 0, width: 800, height: 600 },
		});
		const guestA = host.resolveWebContents(profile, tabA.tabId);
		assert.ok(guestA, "Host-owned WebContentsView should exist");

		// 1. Mutate form value, scroll position, and record JS page token.
		const initialToken = await guestA.executeJavaScript("window.__pageToken");
		await guestA.executeJavaScript(
			"document.querySelector('#note').value = 'draft-preserved'; document.querySelector('#scroller').scrollTop = 64;",
		);

		// 2. Switch to another workspace tab, collapse panel, and simulate renderer reload (detachPresentation).
		const workspaceB = join(profile, "ws-b");
		const tabB = await host.createTab({ workspaceId: workspaceB, path: htmlPathB, activate: true });
		host.setPresentation({
			workspaceId: workspaceB,
			tabId: tabB.tabId,
			visible: true,
			bounds: { x: 0, y: 0, width: 800, height: 600 },
		});
		host.hidePresentation();
		host.detachPresentation();

		// 3. Re-present tabA -> exact same page token, form value, and scrollTop survive with ZERO reload!
		currentZoom = 1.25;
		host.setPresentation({
			workspaceId: profile,
			tabId: tabA.tabId,
			visible: true,
			bounds: { x: 0, y: 0, width: 640, height: 480 },
		});
		assert.equal(await guestA.executeJavaScript("window.__pageToken"), initialToken);
		assert.equal(await guestA.executeJavaScript("document.querySelector('#note').value"), "draft-preserved");
		assert.equal(await guestA.executeJavaScript("document.querySelector('#scroller').scrollTop"), 64);
		logStep("State preservation across hide/switch/detach passed");

		// 4. BrowserCapture while parked (frozen-frame mode): inspect, scroll + refresh frozen frame, capture + frame PNG.
		host.hidePresentation();
		const frozen = await host.captureFrozenFrame(profile, tabA.tabId, "jpeg");
		assert.ok(frozen?.dataUrl.startsWith("data:image/jpeg;base64,"), "Frozen frame JPEG captured while parked");

		const service = new BrowserCaptureService(host);
		const target = { workspaceId: profile, tabId: tabA.tabId };
		const buttonPoint = await guestA.executeJavaScript(
			`(()=>{const r=document.querySelector('#save').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
		);
		const result = await service.inspect(target, buttonPoint);
		assert.equal(result.elements[0]?.element.tag, "button");
		assert.equal(result.elements[0]?.element.locator, "#save");
		assert.equal(result.elements[0]?.element.text, "Save changes");
		assert.ok(
			result.elements.every(
				({ element }) => !element.text.includes("SECRET_VALUE") && !element.text.includes("HIDDEN_TEXT"),
			),
		);

		const scrollerPoint = await guestA.executeJavaScript(
			`(()=>{const r=document.querySelector('#scroller').getBoundingClientRect();return {x:r.x+20,y:r.y+20}})()`,
		);
		const scrollTopBefore = Number(await guestA.executeJavaScript("document.querySelector('#scroller').scrollTop"));
		assert.equal(scrollTopBefore, 64, "scrollTop should remain preserved while parked");
		const afterScrollFrame = await service.scroll(target, { x: 0, y: 100, point: scrollerPoint });
		assert.ok(afterScrollFrame?.dataUrl.startsWith("data:image/jpeg;base64,"), "Scroll returns refreshed frozen frame");
		const scrollTopAfter = Number(await guestA.executeJavaScript("document.querySelector('#scroller').scrollTop"));
		logStep(`Parked scroll check: scrollTop ${scrollTopBefore} -> ${scrollTopAfter}`);
		assert.ok(scrollTopAfter > scrollTopBefore, `Expected parked wheel scroll to increase scrollTop (${scrollTopBefore} -> ${scrollTopAfter})`);

		const screenshot = await service.capture(target, result.url);
		assert.ok(screenshot.data.startsWith("iVBOR"));
		assert.ok(screenshot.width > 0 && screenshot.height > 0);
		await owner.webContents.executeJavaScript(
			"document.documentElement.style.setProperty('--primary','#cccccc');document.documentElement.style.setProperty('--color-browser-selection','#008cff')",
		);
		const framed = await owner.webContents.executeJavaScript(
			`(${frameBrowserScreenshot.toString()})(${JSON.stringify(screenshot.data)},{x:10,y:20,width:100,height:40},${JSON.stringify(result.viewport)})`,
		);
		const png = nativeImage.createFromBuffer(Buffer.from(framed.data, "base64"));
		assert.deepEqual(png.getSize(), { width: framed.width, height: framed.height });
		logStep("BrowserCapture (parked frozen-frame inspect/scroll/capture/frame) passed");

		// 5. Phase 3 Companion Agent CDP while parked in BrowserBackingHost (panel still hidden!).
		const snap = await host.agentSnapshot({ sessionId: "e2e-session-1", workspaceId: profile });
		assert.ok(snap.tree.includes('button "Save changes"'), `Expected Save button in AXTree, got:\n${snap.tree}`);
		const buttonMatch = snap.tree.match(/- (e\d+) button "Save changes"/);
		const inputMatch = snap.tree.match(/- (e\d+) textbox "Note"/);
		assert.ok(buttonMatch?.[1], "Save button uid found");
		assert.ok(inputMatch?.[1], "Note input uid found");

		await host.agentFill({ sessionId: "e2e-session-1", workspaceId: profile, uid: inputMatch[1], text: "filled-by-cdp" });
		assert.equal(await guestA.executeJavaScript("document.querySelector('#note').value"), "filled-by-cdp");

		await host.agentClick({ sessionId: "e2e-session-1", workspaceId: profile, uid: buttonMatch[1] });
		assert.equal(await guestA.executeJavaScript("document.body.dataset.clicked"), "yes");

		const cdpShot = await host.agentScreenshot({ sessionId: "e2e-session-1", workspaceId: profile });
		assert.equal(cdpShot.mimeType, "image/jpeg");
		assert.ok(cdpShot.data.length > 100);

		const consoleLogs = await host.agentConsole({ sessionId: "e2e-session-1", workspaceId: profile, limit: 20 });
		assert.ok(
			consoleLogs.messages.some((m) => m.text.includes("clicked-save")),
			`Expected console message 'clicked-save', got: ${JSON.stringify(consoleLogs.messages)}`,
		);

		await assert.rejects(
			host.agentCdp({ sessionId: "e2e-session-1", workspaceId: profile, method: "Network.getCookies" }),
			/not allowed/i,
		);
		logStep("Companion Agent CDP (parked snapshot/fill/click/screenshot/console/allowlist) passed");

		// 6. Security guards on BrowserCaptureService.
		await assert.rejects(
			service.capture({ workspaceId: profile, tabId: "non-existent-tab" }, result.url),
			/not available|unavailable/i,
		);
		await assert.rejects(service.capture(target, "https://previous.test/"), /changed/);
		logStep("BrowserCapture security guards passed");

		// 7. Bounded LRU eviction (maxLiveBackgroundPanes: 2) and lazy restore on reactivation.
		const htmlPathC = join(fixturesDir, "capture-fixture-c.html");
		const htmlPathD = join(fixturesDir, "capture-fixture-d.html");
		await writeFile(htmlPathC, `<html><body><h1 id="c">Page C</h1></body></html>`);
		await writeFile(htmlPathD, `<html><body><h1 id="d">Page D</h1></body></html>`);
		await host.createTab({ workspaceId: workspaceB, path: htmlPathC, activate: true });
		await host.createTab({ workspaceId: workspaceB, path: htmlPathD, activate: true });
		const snapB = host.listTabs(workspaceB);
		const discardedTabs = snapB.tabs.filter((t) => t.discarded);
		assert.ok(discardedTabs.length >= 1, `Expected LRU eviction to discard oldest background tab, got: ${JSON.stringify(snapB.tabs)}`);
		const discardedTab = discardedTabs[0];
		assert.ok(discardedTab, "Discarded tab exists");
		await host.selectTab(workspaceB, discardedTab.tabId);
		const restoredSnap = host.listTabs(workspaceB);
		const restoredTab = restoredSnap.tabs.find((t) => t.tabId === discardedTab.tabId);
		assert.equal(restoredTab?.discarded, false, "Selecting a discarded tab lazily restores it");
		logStep("Bounded LRU eviction & lazy restore passed");

		logStep("ALL real Electron built-in browser integration checks passed!");
	} catch (error) {
		console.error(error);
		exitCode = 1;
	} finally {
		host.dispose();
		owner?.destroy();
		if (dirname(resolve(profile)) === resolve(tmpdir()) && basename(profile).startsWith("tengen-browser-capture-")) {
			await rm(profile, { recursive: true, force: true }).catch(() => undefined);
		}
		app.exit(exitCode);
	}
}

void run();
