import { join } from "node:path";

/** 供 pre-ready 启动与配置存储共用，不能在模块加载时提前解析 TENGEN_HOME。 */
export function desktopConfigPath(home: string): string {
	return join(home, "desktop-config.json");
}

export function chromiumHttp3Enabled(raw: unknown): boolean {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	// 新字段即使损坏也不回退到可能已过时的旧偏好。
	if ("chromiumHttp3" in raw) return raw.chromiumHttp3 === true;
	return "modelHttp3" in raw && raw.modelHttp3 === true;
}
