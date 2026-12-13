import { BASE_RATIO, CAPTURE_RATIOS, type FrameRaster, type RasterLayer } from "./raster/types";

/**
 * 倍率比较的容差：缩放落在 1.01 这种地方时，多截一档 4 倍像素的图换来的锐度看不出来，
 * 而 0.98 的锐度也看不出差别。
 */
const RATIO_SLACK = 1.02;

/**
 * 截这一档时宿主实际出图的倍率，分块的像素预算按它算。
 *
 * 小数缩放的显示器（Windows 125% / 150% / 250%）上，宿主不管要哪一档都按显示器自己的倍率
 * 出图——边框粗细按设备像素取整，别的倍率排出来的版面与活体对不上——入库时再重采样到这一档。
 * 预算还按 1 倍算的话，150% 屏上一块基础层就是 2.25 倍的像素，宿主在主线程上同步编码，
 * 一块能卡住所有窗口的输入六七十毫秒。
 */
export function captureScale(ratio: number, dpr: number): number {
	const fractionalDisplay = Math.abs(dpr - Math.round(dpr)) > 0.01;
	return fractionalDisplay ? Math.max(ratio, dpr) : ratio;
}

/**
 * 这块屏幕能用上的截图倍率，升序：最高一档按显示器缩放封顶（1 倍屏截 2 倍是白花编码），
 * 所以 1 倍屏上只有基础层，从不按需截。
 */
export function captureRatios(dpr: number): number[] {
	const top = Math.min(CAPTURE_RATIOS[CAPTURE_RATIOS.length - 1], Math.max(BASE_RATIO, dpr));
	return [...new Set(CAPTURE_RATIOS.map((ratio) => Math.min(ratio, top)))];
}

/** 在 zoom 下该截的那一档：够用（≥ zoom × dpr）的最小一档，都不够就取最高档。 */
export function captureRatioFor(zoom: number, dpr: number): number {
	const ratios = captureRatios(dpr);
	return ratios.find((ratio) => ratio * RATIO_SLACK >= zoom * dpr) ?? ratios[ratios.length - 1];
}

/** 这一块此刻画得出来：截到了，像素也在内存里（有 blob: URL）。 */
function paintable(tile: RasterLayer["tiles"][number]): boolean {
	return tile !== null && tile.url !== null;
}

/** 一层的新旧：最旧那一块的代数。 */
export function layerFreshness(layer: RasterLayer): number {
	let oldest = Number.POSITIVE_INFINITY;
	for (const tile of layer.tiles) if (tile !== null) oldest = Math.min(oldest, tile.generation);
	return oldest;
}

/**
 * FrameView 画什么。
 *
 * `under`：每一块都画得出来的层里够用（ratio ≥ needed）的最小一档，都不够就取最清晰的
 * 那一层——远景下用缩略层或半分辨率层，解码最便宜（77 帧全按 1 倍解码约 400MB，0.5 倍
 * 约 100MB）。像素还在库里没读回来的层不算：拿它当底层，那几块就是空的；比下面的完整层
 * 旧的也不算。`over`：截的层（基础层或按需层）里已经画得出来的块，盖在 under 上，只在
 * under 不够用时才有（比 under 旧的块由 selectTiles 滤掉）。
 */
export function pickLayers(
	raster: FrameRaster,
	neededRatio: number,
): { under: RasterLayer | null; over: RasterLayer | null } {
	const needed = neededRatio / RATIO_SLACK;
	const complete = raster.layers.filter((layer) => layer.tiles.length > 0 && layer.tiles.every(paintable));
	// 新的比清晰的要紧：比下面某个完整层还旧的层不用（改稿后基础层先截好，旧的 2 倍层
	// 不能在 agent 一直改的这段时间里把上一版设计清清楚楚地摆着）。下面的层按倍率升序。
	let freshest = Number.NEGATIVE_INFINITY;
	const usable = complete.filter((layer) => {
		const freshness = layerFreshness(layer);
		const ok = freshness >= freshest;
		freshest = Math.max(freshest, freshness);
		return ok;
	});
	const under = usable.find((layer) => layer.ratio >= needed) ?? usable[usable.length - 1] ?? null;
	const captured = raster.layers.filter((layer) => layer.ratio >= BASE_RATIO);
	const target = captured.find((layer) => layer.ratio >= needed) ?? captured[captured.length - 1] ?? null;
	const over =
		target !== null &&
		(under === null || (under.ratio < needed && target.ratio > under.ratio)) &&
		target.tiles.some(paintable)
			? target
			: null;
	return { under, over };
}
