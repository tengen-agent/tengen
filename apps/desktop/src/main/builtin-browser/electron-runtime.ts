import { createRequire } from "node:module";
import type * as ElectronModule from "electron";

const nodeRequire = createRequire(import.meta.url);

/**
 * 惰性加载 Electron 主进程模块，确保在纯 Node 环境下导入内置浏览器协调层
 * （例如 `agent-runtime/composition.ts` 的无头测试）不会触发 `electron` 二进制探测失败。
 */
export function getElectronModule(): typeof ElectronModule {
	return nodeRequire("electron") as typeof ElectronModule;
}
