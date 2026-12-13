// @vitest-environment jsdom
import type { SshHostFormInput } from "@preload/api-types/ssh";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SshHostDialog } from "./SshHostDialog";
import { useSshHostsSettingsModel } from "./useSshHostsSettingsModel";

const platform = vi.hoisted(() => ({ isWindows: true }));
vi.mock("@shared/lib/platform", () => platform);
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function DialogHarness() {
	const model = useSshHostsSettingsModel();
	return <><button type="button" onClick={model.actions.startAdd}>{model.labels.addTitle}</button><SshHostDialog model={model} /></>;
}

function setup() {
	const created: SshHostFormInput[] = [];
	const listingState: boolean[] = [];
	const ssh = {
		listHosts: async () => [],
		createHost: async (input: SshHostFormInput) => { created.push(input); },
		onHostsChanged: () => () => {},
		onHostStatusChanged: () => () => {},
		listWslDistros: async () => {
			listingState.push(Boolean(screen.queryByRole("combobox", { name: "sshFieldDistro" })));
			return [{ name: "Ubuntu", internal: false }, { name: "docker-desktop", internal: true }];
		},
	};
	vi.stubGlobal("tengen", { ssh });
	render(<DialogHarness />);
	return { created, listingState, user: userEvent.setup() };
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	platform.isWindows = true;
});

describe("WSL 主机表单", () => {
	it("Windows 进入 WSL 表单后才加载列表，隐藏容器发行版并提交所选目标", async () => {
		const { created, listingState, user } = setup();
		await user.click(screen.getByRole("button", { name: "sshAddHost" }));
		expect(listingState).toEqual([]);
		await user.click(screen.getByRole("button", { name: "sshKindWsl" }));
		await screen.findByRole("option", { name: "Ubuntu" });
		expect(listingState).toEqual([true]);
		expect(screen.queryByRole("option", { name: "docker-desktop" })).toBeNull();
		await user.click(screen.getByRole("checkbox", { name: "wslDistroShowInternal" }));
		expect(screen.getByRole("option", { name: "docker-desktop" }).textContent).toBe("docker-desktop");
		await user.selectOptions(screen.getByRole("combobox", { name: "sshFieldDistro" }), "Ubuntu");
		await user.click(screen.getByRole("button", { name: "sshSaveHost" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(created).toEqual([{ kind: "wsl", label: "Ubuntu", target: "Ubuntu" }]);
	});

	it("非 Windows 不显示 WSL 入口", async () => {
		platform.isWindows = false;
		const { listingState, user } = setup();
		await user.click(screen.getByRole("button", { name: "sshAddHost" }));
		await screen.findByRole("dialog");
		expect(screen.queryByRole("button", { name: "sshKindWsl" })).toBeNull();
		expect(listingState).toEqual([]);
	});
});
