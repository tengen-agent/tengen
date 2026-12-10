import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { createCellKey } from "./cellKeys";
import { getColumnWidth, getRowHeight, parseWorkbook } from "./parseWorkbook";
import { SheetHeaders } from "./SheetHeaders";

function buildWorkbookBytes(): ArrayBuffer {
	const workbook = XLSX.utils.book_new();
	const worksheet = XLSX.utils.aoa_to_sheet([
		["Header", null, "Total"],
		["Item", 10, { f: "B2*2", v: 20, t: "n" }],
	]);
	worksheet["!merges"] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }];
	worksheet["!rows"] = [{ hpx: 32 }, { hidden: true }];
	worksheet["!cols"] = [{ wch: 20 }, { hidden: true }];
	XLSX.utils.book_append_sheet(workbook, worksheet, "Summary");
	return XLSX.write(workbook, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

describe("office-viewer spreadsheet helpers", () => {
	it("parses workbook cells, merges, formulas, and dimensions", () => {
		const [sheet] = parseWorkbook(buildWorkbookBytes());
		expect(sheet.name).toBe("Summary");
		expect(sheet.cells.get(createCellKey(0, 0))).toMatchObject({
			value: "Header",
			colSpan: 2,
			rowSpan: 1,
		});
		expect(sheet.coveredCells.has(createCellKey(0, 1))).toBe(true);
		expect(sheet.cells.get(createCellKey(1, 2))?.title).toBe("20\n=B2*2");
		expect(getRowHeight(sheet, 0)).toBe(32);
		expect(getRowHeight(sheet, 1)).toBe(0);
		expect(getColumnWidth(sheet, 0)).toBe(125);
		expect(getColumnWidth(sheet, 1)).toBe(0);
	});

	it("renders column and row headers for the visible spreadsheet range", () => {
		const [sheet] = parseWorkbook(buildWorkbookBytes());
		const html = renderToStaticMarkup(
			<SheetHeaders
				sheet={sheet}
				viewport={{ left: 0, top: 0, width: 400, height: 300 }}
				visible={{ startColumn: 0, endColumn: 3, startRow: 0, endRow: 2 }}
			/>,
		);
		expect(html).toContain(">A<");
		expect(html).toContain(">B<");
		expect(html).toContain(">C<");
		expect(html).toContain(">1<");
		expect(html).toContain(">2<");
	});
});
