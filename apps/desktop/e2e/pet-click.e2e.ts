const modeSelector = '[data-setting-section-id="pet-behavior"] button[aria-haspopup="dialog"]';
const showSelector = '[data-setting-section-id="pet-display"] button[role="switch"]';

async function clickPet(clickCount: number) {
	return browser.electron.execute(async (electron, count) => {
		const windows = electron.BrowserWindow.getAllWindows();
		const pet = windows.find((win) => win.webContents.getURL().includes("/pet.html"));
		const main = windows.find((win) => win.webContents.getURL().includes("/index.html"));
		if (!pet || !main) throw new Error("Missing desktop pet or main window");
		pet.focus();
		const contents = pet.webContents;
		// 等待 Renderer 处理完 click，再借同一桥接的往返确认此前的 IPC 已送达。
		const point = await contents.executeJavaScript(`(() => {
			const slot = document.querySelector('[data-testid="pet-video-slot"]');
			const bounds = slot.getBoundingClientRect();
			window.petClickDone = new Promise((resolve) => {
				window.addEventListener('click', () => window.tengenPet.setMousePassthrough(false).then(() => resolve(true)), { once: true });
			});
			return { x: Math.round(bounds.left + bounds.width / 2), y: Math.round(bounds.top + bounds.height / 2) };
		})()`);
		contents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: count });
		contents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: count });
		await contents.executeJavaScript("window.petClickDone");
		return main.isVisible();
	}, clickCount);
}

async function configureAndHide(labels: string[]) {
	await browser.execute((selector) => document.querySelector<HTMLButtonElement>(selector)?.click(), modeSelector);
	await browser.waitUntil(() =>
		browser.execute((selector, names) => {
			const id = document.querySelector(selector)?.getAttribute("aria-controls");
			const menu = id && document.getElementById(id);
			if (!menu) return false;
			const option = Array.from(menu.querySelectorAll("button")).find((button) =>
				names.includes(button.textContent?.trim() ?? ""),
			);
			if (!option) return false;
			option.click();
			return true;
		}, modeSelector, labels),
	);
	await browser.waitUntil(() =>
		browser.execute((selector, names) => {
			const trigger = document.querySelector<HTMLButtonElement>(selector);
			return !!trigger && !trigger.disabled && names.includes(trigger.textContent?.trim() ?? "");
		}, modeSelector, labels),
	);
	await browser.electron.execute((electron) => {
		const main = electron.BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes("/index.html"));
		if (!main) throw new Error("Missing main window");
		main.hide();
	});
}

describe("桌宠唤起主窗口", () => {
	it("双击、单击和关闭即时生效，隐藏桌宠后保留选择", async () => {
		await browser.waitUntil(async () => (await browser.getUrl()).includes("/index.html"), { timeout: 60_000 });
		await browser.execute(() => {
			window.location.hash = "/settings/pet";
		});
		await browser.waitUntil(() => browser.execute((selector) => !!document.querySelector(selector), modeSelector));
		await browser.execute((selector) => {
			const toggle = document.querySelector<HTMLButtonElement>(selector);
			if (!toggle) throw new Error("Missing show pet switch");
			if (toggle.getAttribute("aria-checked") !== "true") toggle.click();
		}, showSelector);
		try {
			await browser.waitUntil(() =>
				browser.electron.execute(async (electron) => {
					const pet = electron.BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes("/pet.html"));
					if (!pet?.isVisible()) return false;
					return pet.webContents.executeJavaScript(`!!document.querySelector('[data-testid="pet-video-slot"]')`);
				}),
			);
			await configureAndHide(["双击", "Double-click"]);
			expect(await clickPet(1)).toBe(false);
			expect(await clickPet(2)).toBe(true);
			await configureAndHide(["关闭", "Off"]);
			expect(await clickPet(1)).toBe(false);
			expect(await clickPet(2)).toBe(false);
			await configureAndHide(["单击", "Single-click"]);
			expect(await clickPet(1)).toBe(true);
		} finally {
			await browser.execute((selector) => document.querySelector<HTMLButtonElement>(selector)?.click(), showSelector);
		}
		await browser.waitUntil(() =>
			browser.execute((selector) => document.querySelector<HTMLButtonElement>(selector)?.disabled, modeSelector),
		);
		const saved = await browser.execute((selector) => document.querySelector(selector)?.textContent?.trim(), modeSelector);
		expect(saved).toMatch(/^(单击|Single-click)$/);
	});
});
