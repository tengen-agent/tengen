import { CAPTURE_PIXEL_BUDGET, MAX_TILE_EDGE, type TileRect } from "./types";

/**
 * 一层的分块：每块就是一次截图的视口。
 *
 * 宽度方向按 MAX_TILE_EDGE 均分成列（几乎总是一列：frame 很少宽过 4096）；高度方向在
 * 像素预算内均分成行。均分而不是「尽量大、最后一块往回挪」：4200 高的 frame 按后者是两块
 * 4096 高、几乎完全重叠的图，编码成本翻倍；均分是两块 2100。除不尽时最后一块往回挪到
 * 正好贴住 frame 底边，与上一块重叠几像素，不裁、不拼，任何时候都不需要画布操作。
 *
 * `ratio` 是实际出图的倍率（见 captureScale），不一定是这一层的标称倍率。
 */
export function planLayerGrid(size: { width: number; height: number }, ratio: number): TileRect[] {
	const width = Math.max(1, Math.round(size.width));
	const height = Math.max(1, Math.round(size.height));
	const columns = Math.ceil(width / MAX_TILE_EDGE);
	const tileWidth = Math.ceil(width / columns);
	const maxHeight = Math.max(1, Math.min(MAX_TILE_EDGE, Math.floor(CAPTURE_PIXEL_BUDGET / (tileWidth * ratio * ratio))));
	const rows = Math.ceil(height / maxHeight);
	const tileHeight = Math.ceil(height / rows);
	const grid: TileRect[] = [];
	for (let row = 0; row < rows; row += 1) {
		for (let column = 0; column < columns; column += 1) {
			grid.push({
				x: Math.min(column * tileWidth, width - tileWidth),
				y: Math.min(row * tileHeight, height - tileHeight),
				width: tileWidth,
				height: tileHeight,
			});
		}
	}
	return grid;
}

/** 两个矩形是否相交（边贴边不算）。 */
export function rectsIntersect(a: TileRect, b: TileRect): boolean {
	return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** 四周各外扩 dx / dy。 */
export function inflateRect(rect: TileRect, dx: number, dy: number): TileRect {
	return { x: rect.x - dx, y: rect.y - dy, width: rect.width + dx * 2, height: rect.height + dy * 2 };
}

export function sameRect(a: TileRect, b: TileRect): boolean {
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
