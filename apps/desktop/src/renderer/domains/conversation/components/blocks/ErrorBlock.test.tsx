// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { expect, it } from "vitest";
import enChat from "@/shared/i18n/locales/en/chat.json";
import zhChat from "@/shared/i18n/locales/zh/chat.json";
import { fullHistoryToChat } from "../../services/chat-service";
import { ErrorBlockView } from "./ErrorBlock";

it.each([
	["zh", "模型网关返回异常", "已达到重试次数上限", "查看详情", "复制脱敏诊断", "已复制"],
	["en", "The model gateway returned an error", "Retry limit reached", "Show details", "Copy redacted diagnostics", "Copied"],
])("%s：恢复错误卡时显示原文，但剪贴板只包含白名单诊断", async (lng, title, reason, show, copy, copied) => {
	const user = userEvent.setup();
	const i18n = createInstance();
	await i18n.init({ resources: { zh: { chat: zhChat }, en: { chat: enChat } }, lng, ns: ["chat"], defaultNS: "chat" });
	const message = "Upstream returned an unsupported response. https://private.invalid/?token=secret";
	const items = fullHistoryToChat([
		{ type: "message", message: { role: "user", content: "hello", timestamp: 1 } },
		{
			type: "error",
			entryId: "failure",
			turnId: "turn",
			message,
			timestamp: "2026-08-13T00:00:00.000Z",
			origin: "provider",
			code: "AI_TRANSPORT_FAILED",
			retryable: true,
			details: {
				statusCode: 502,
				providerCode: "upstream_protocol_error",
				modelId: "private-model",
				provider: "private-provider",
				requestId: "private-request",
				faultLocation: "gateway",
				api: "openai-responses",
				transport: "sse",
				durationMs: 2250,
				phase: "response",
				retryAttempts: 2,
				retryStopReason: "attempts-exhausted",
			},
		},
	]);
	const block = items.flatMap((item) => (item.kind === "agent" ? item.blocks : [])).find((item) => item.type === "error");
	if (!block) throw new Error("Expected an error card");
	const tree = (details = block.details) => (
		<I18nextProvider i18n={i18n}>
			<ErrorBlockView block={{ ...block, details }} />
		</I18nextProvider>
	);
	const view = render(tree());
	expect(screen.getByText(title)).toBeTruthy();
	await user.click(screen.getByRole("button", { name: show }));
	expect(screen.getByText(message)).toBeTruthy();
	expect(screen.getByText(lng === "zh" ? "已自动重试 2 次" : "Retried 2 time(s) automatically")).toBeTruthy();
	const panel = screen.getByText(/private-model/);
	expect(panel.textContent).toContain(reason);
	expect(panel.textContent).toContain("2250 ms");
	expect(panel.textContent).toContain("SSE");
	expect(panel.textContent).toContain(lng === "zh" ? "适合自动重试：是" : "Eligible for automatic retry: yes");
	expect(screen.queryByRole("button", { name: lng === "zh" ? "恢复" : "Resume" })).toBeNull();
	await user.click(screen.getByRole("button", { name: copy }));
	expect(await screen.findByRole("button", { name: copied })).toBeTruthy();
	const text = await navigator.clipboard.readText();
	for (const value of ["502", "AI_TRANSPORT_FAILED", "upstream_protocol_error", "2250 ms", "openai-responses", reason]) {
		expect(text).toContain(value);
	}
	expect(text).not.toMatch(/private|secret|unsupported response/);
	view.rerender(tree({ ...block.details, api: "private-api", providerCode: "private_token", code: "AI_PRIVATE_SECRET" }));
	await user.click(screen.getByRole("button", { name: copied }));
	const safe = await navigator.clipboard.readText();
	expect(safe).not.toMatch(/private|secret|upstream_protocol_error/i);
	expect(safe).toContain("502");
});

it("显式零次重试覆盖旧历史推算值，不把可重试误报为已执行", async () => {
	const i18n = createInstance();
	await i18n.init({ resources: { zh: { chat: zhChat } }, lng: "zh", ns: ["chat"], defaultNS: "chat" });
	render(
		<I18nextProvider i18n={i18n}>
			<ErrorBlockView
				block={{
					type: "error",
					id: "gateway-timeout",
					kind: "gateway_timeout",
					text: "Gateway timeout",
					attempts: 2,
					details: { statusCode: 504, retryable: true, retryAttempts: 0, retryStopReason: "disabled" },
				}}
			/>
		</I18nextProvider>
	);
	expect(screen.queryByText(/已自动重试/)).toBeNull();
	await userEvent.setup().click(screen.getByRole("button", { name: "查看详情" }));
	const panel = screen.getByText(/未启用自动重试/);
	expect(panel.textContent).toContain("实际自动重试次数：0");
	expect(panel.textContent).toContain("适合自动重试：是");
});
