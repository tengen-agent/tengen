import path, { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import ts from "@typescript/typescript6";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { fontSizeCssTransform } from "./scripts/font-size-css-plugin.js";
import {
	resolveSpeechInputBuildConfig,
	SPEECH_INPUT_ENABLED_ENV,
} from "./scripts/speech-input-build-config.js";

function hostApiAccessTransform(): Plugin {
	const rendererRoot = path.resolve(import.meta.dirname, "src/renderer").replaceAll("\\", "/");
	const hostApiModule = `${rendererRoot}/shared/host-api.ts`;
	return {
		name: "tengen-host-api-access",
		enforce: "pre",
		transform(code, id) {
			const cleanId = id.split("?", 1)[0]?.replaceAll("\\", "/");
			if (!cleanId?.startsWith(`${rendererRoot}/`) || cleanId === hostApiModule || !/\.tsx?$/.test(cleanId)) {
				return null;
			}

			const scriptKind = cleanId.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
			const sourceFile = ts.createSourceFile(cleanId, code, ts.ScriptTarget.Latest, true, scriptKind);
			const replacements: Array<{ start: number; end: number }> = [];
			const visit = (node: ts.Node): void => {
				if (
					ts.isPropertyAccessExpression(node) &&
					node.name.text === "tengen" &&
					ts.isIdentifier(node.expression) &&
					node.expression.text === "window"
				) {
					replacements.push({ start: node.getStart(sourceFile), end: node.getEnd() });
				}
				ts.forEachChild(node, visit);
			};
			visit(sourceFile);
			if (replacements.length === 0) return null;

			let transformed = code;
			for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
				transformed = `${transformed.slice(0, replacement.start)}__tengenHostApi${transformed.slice(replacement.end)}`;
			}
			return {
				code: `import { hostApi as __tengenHostApi } from "@shared/host-api";\n${transformed}`,
				map: null,
			};
		},
	};
}

export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, process.cwd(), "TENGEN_");
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("TENGEN_") && value !== undefined) env[key] = value;
	}
	const speechInputBuildConfig = resolveSpeechInputBuildConfig({ env });
	const rawDevServerPort = process.env.TENGEN_DESKTOP_DEV_PORT ?? env.TENGEN_DESKTOP_DEV_PORT ?? "3020";
	const devServerPort = Number(rawDevServerPort);
	if (!Number.isInteger(devServerPort) || devServerPort < 1 || devServerPort > 65_535) {
		throw new Error(`Invalid TENGEN_DESKTOP_DEV_PORT: ${rawDevServerPort}`);
	}
	// 外观「界面主题」区段：默认隐藏；TENGEN_SHOW_UI_THEME=true 时展示（shell > .env）
	const showUiTheme = process.env.TENGEN_SHOW_UI_THEME ?? env.TENGEN_SHOW_UI_THEME ?? "";

	return {
		oxc: { target: "chrome156" },
		define: {
			"process.env.TENGEN_SHOW_UI_THEME": JSON.stringify(showUiTheme),
			// 云服务构建期开关：默认 false（lite）；只有 TENGEN_CLOUD_ENABLED=true 才产出完全体。
			// cloud 分支经常量折叠被整体裁掉（含动态 import 的 chunk）。
			"process.env.TENGEN_CLOUD_ENABLED": JSON.stringify(
				(process.env.TENGEN_CLOUD_ENABLED ?? env.TENGEN_CLOUD_ENABLED) === "true" ? "true" : "false",
			),
			[`process.env.${SPEECH_INPUT_ENABLED_ENV}`]: JSON.stringify(String(speechInputBuildConfig.enabled)),
		},
		plugins: [
			hostApiAccessTransform(),
			react(),
			tailwindcss(),
			fontSizeCssTransform(),
		],
		root: "src/renderer",
		base: "./",
		resolve: {
			alias: {
				"@shared": path.resolve(import.meta.dirname, "./src/renderer/shared"),
				"@domains": path.resolve(import.meta.dirname, "./src/renderer/domains"),
				"@cloud": path.resolve(import.meta.dirname, "./src/renderer/cloud"),
				"@tengen/remote-desktop": path.resolve(import.meta.dirname, "../../packages/remote-desktop/src/index.ts"),
				"@": path.resolve(import.meta.dirname, "./src"),
			},
		},
		worker: {
			format: "es",
		},
		build: {
			outDir: resolve(process.cwd(), "dist/renderer"),
			emptyOutDir: false,
			sourcemap: false,
			rolldownOptions: {
				input: {
					main: resolve(import.meta.dirname, "src/renderer/index.html"),
					pet: resolve(import.meta.dirname, "src/renderer/pet.html"),
					onboarding: resolve(import.meta.dirname, "src/renderer/onboarding.html"),
					"remote-desktop-host": resolve(import.meta.dirname, "src/renderer/remote-desktop-host.html"),
				},
			},
		},
		server: {
			// Keep off 3000 (apps/site Next).
			host: "127.0.0.1",
			port: devServerPort,
			strictPort: true,
			warmup: {
				clientFiles: ["./main.tsx", "./renderApp.tsx", "./domains/conversation/components/NewSessionPage.tsx"],
			},
		},
	};
});
