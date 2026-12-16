import { expect, it } from "vitest";
import { probeOfflineView } from "./offline-view.js";

it("Pi 1.10.0 不能直接初始化只读库；一致副本可离线读取，源文件不变且不重放", async () => {
	expect(await probeOfflineView()).toEqual({ kinds: ["pi.user", "pi.assistant"], calls: 1 });
});
