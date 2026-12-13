import { describe, expect, it } from "vitest";
import { planLayerGrid } from "../src/canvas/raster/tile-grid";
import { CAPTURE_PIXEL_BUDGET, MAX_TILE_EDGE, type TileRect } from "../src/canvas/raster/types";

function covers(grid: readonly TileRect[], size: { width: number; height: number }): boolean {
	for (let y = 0; y < size.height; y += 97) {
		for (let x = 0; x < size.width; x += 97) {
			if (!grid.some((tile) => x >= tile.x && x < tile.x + tile.width && y >= tile.y && y < tile.y + tile.height)) {
				return false;
			}
		}
	}
	return true;
}

describe("planLayerGrid", () => {
	it("captures an ordinary frame at the base ratio in one shot", () => {
		expect(planLayerGrid({ width: 1440, height: 900 }, 0.5)).toEqual([{ x: 0, y: 0, width: 1440, height: 900 }]);
	});

	it("keeps every tile within the host viewport and the per-capture pixel budget", () => {
		for (const size of [
			{ width: 1440, height: 38_800 },
			{ width: 390, height: 12_800 },
			{ width: 12_000, height: 900 },
			{ width: 1440, height: 1080 },
		]) {
			for (const ratio of [0.5, 1, 2]) {
				const grid = planLayerGrid(size, ratio);
				for (const tile of grid) {
					expect(tile.width).toBeLessThanOrEqual(MAX_TILE_EDGE);
					expect(tile.height).toBeLessThanOrEqual(MAX_TILE_EDGE);
					expect(tile.width * tile.height * ratio * ratio).toBeLessThanOrEqual(CAPTURE_PIXEL_BUDGET);
					expect(tile.x + tile.width).toBeLessThanOrEqual(size.width);
					expect(tile.y + tile.height).toBeLessThanOrEqual(size.height);
					expect(tile.x).toBeGreaterThanOrEqual(0);
					expect(tile.y).toBeGreaterThanOrEqual(0);
				}
				expect(covers(grid, size)).toBe(true);
			}
		}
	});

	it("splits a tall frame into even rows instead of two nearly identical full-size tiles", () => {
		const grid = planLayerGrid({ width: 1440, height: 4200 }, 0.5);
		expect(grid.map((tile) => tile.height)).toEqual([2100, 2100]);
		expect(grid.map((tile) => tile.y)).toEqual([0, 2100]);
	});

	it("shifts the last tile back to end at the frame edge instead of cropping it", () => {
		const grid = planLayerGrid({ width: 1440, height: 38_801 }, 2);
		const last = grid[grid.length - 1];
		expect(last.y + last.height).toBe(38_801);
		expect(grid.every((tile) => tile.height === last.height)).toBe(true);
	});

	it("needs more, smaller tiles once the pixel budget binds before the viewport cap", () => {
		const size = { width: 1440, height: 38_800 };
		expect(planLayerGrid(size, 0.5).length).toBe(planLayerGrid(size, 1).length);
		expect(planLayerGrid(size, 1).length).toBeLessThan(planLayerGrid(size, 2).length);
	});
});
