export const LINUX_RELEASE_TARGETS = Object.freeze(["AppImage", "deb", "rpm"]);

export const LINUX_RELEASE_EXTENSIONS = Object.freeze([".AppImage", ".deb", ".rpm"]);

export const LINUX_PACKAGE_METADATA = Object.freeze({
	author: Object.freeze({
		name: "Tengen",
		email: "tengen-agent@users.noreply.github.com",
	}),
	homepage: "https://github.com/tengen-agent/tengen",
	license: "Apache-2.0",
	maintainer: "Tengen <tengen-agent@users.noreply.github.com>",
	vendor: "Tengen",
});
