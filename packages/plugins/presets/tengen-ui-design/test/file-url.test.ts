import { expect, it } from "vitest";
import { toTengenFileUrl } from "../src/cards/file-url";

it("converts a Windows path into a valid tengen-file URL", () => {
	const url = toTengenFileUrl(String.raw`C:\Users\flowerwine\.tengen\conversation\frame 1.png`);

	expect(url).toBe("tengen-file://local/C:/Users/flowerwine/.tengen/conversation/frame%201.png");
	expect(new URL(url)).toMatchObject({ host: "local", pathname: "/C:/Users/flowerwine/.tengen/conversation/frame%201.png" });
});

it("preserves the leading separator of a POSIX path", () => {
	expect(toTengenFileUrl("/home/user/frame.png")).toBe("tengen-file://local/home/user/frame.png");
});
