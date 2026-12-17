import { appendFile, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createNodeFileReadSession, createReadTool } from "../../../src/coding/index.js";

const budget = 32 * 1024 * 1024;
const tooLarge = { details: { code: "read_file_too_large", retryable: false } };

async function setup() {
	const cwd = await mkdtemp(join(import.meta.dirname, ".window-"));
	onTestFinished(() => rm(cwd, { force: true, recursive: true }));
	const session = createNodeFileReadSession({ cwd, sessionId: "session" });
	onTestFinished(() => session.dispose());
	const tool = createReadTool(cwd, { ...session.sandbox, preserveFullText: (path) => path.endsWith("SKILL.md") });
	const run = async (path: string, offset = 1, limit?: number) => {
		const signal = new AbortController().signal;
		const prepared = await session.prepareRead(path, cwd, "session", signal);
		return prepared.run(() =>
			tool.execute({ sessionId: "session", turnId: "t", toolCallId: "r", signal, input: { path, offset, limit } }),
		);
	};
	return { cwd, run };
}

it("预算内的密集短行也只跨能力端口交付选区，不展开整个文件", async () => {
	const { cwd, run } = await setup();
	const rows = 1024 * 1024;
	await writeFile(join(cwd, "rows.txt"), `${"\n".repeat(rows)}end`);
	const session = createNodeFileReadSession({ cwd, sessionId: "s" });
	onTestFinished(() => session.dispose());
	const page = await session.fullAccess.readSource(join(cwd, "rows.txt"), {
		sessionId: "s",
		signal: new AbortController().signal,
		range: { offset: rows + 1, limit: 1 },
	});
	expect(Buffer.isBuffer(page)).toBe(false);
	expect(page).toMatchObject({ bytes: Buffer.from("end"), totalLines: rows + 1, selectedBytes: 3 });
	expect((await run("rows.txt", rows + 1, 1)).content[0]).toMatchObject({ text: `${rows + 1}:end` });
});

it("大日志不整份装载，超长首行有准确字节数，按原始行号续读并保留末尾空行", async () => {
	const { cwd, run } = await setup();
	const file = join(cwd, "output.log");
	const block = Buffer.alloc(1024 * 1024, 97);
	for (let i = 0; i < 33; i++) await appendFile(file, block);
	await appendFile(file, "\n中文\nend\n");
	const first = await run("output.log");
	expect(first.content[0]).toMatchObject({ text: expect.stringContaining("Line 1 is 33.0MB") });
	expect(first.details).toMatchObject({
		totalLines: 4,
		truncation: {
			firstLineExceedsLimit: true,
			totalLines: 4,
			totalBytes: 33 * 1024 * 1024 + Buffer.byteLength("\n中文\nend\n"),
		},
	});
	expect((await run("output.log", 2, 1)).content[0]).toMatchObject({
		text: "2:中文\n\n[2 more lines in file. Use offset=3 to continue.]",
	});
	expect((await run("output.log", 3)).content[0]).toMatchObject({ text: "3:end\n4:" });
	await expect(run("output.log", 5)).rejects.toMatchObject({ details: { code: "read_offset_out_of_range" } });
});

it("a truncated UTF-8 line cannot change the encoding of earlier lines", async () => {
	const { cwd, run } = await setup();
	const file = join(cwd, "utf8.log");
	await writeFile(file, `中\n${"界".repeat(20_000)}`);
	const block = Buffer.alloc(1024 * 1024, 97);
	for (let i = 0; i < 32; i++) await appendFile(file, block);
	expect((await run("utf8.log")).content[0]).toMatchObject({ text: expect.stringContaining("1:中\n") });
});

it("binary classification applies to the whole stream, not only the selected lines", async () => {
	const { cwd, run } = await setup();
	const file = join(cwd, "binary");
	const block = Buffer.alloc(1024 * 1024, 1);
	for (let i = 0; i < 32; i++) await appendFile(file, block);
	await appendFile(file, "\nok");
	await expect(run("binary", 2)).rejects.toMatchObject(tooLarge);
});

it("GB18030 long lines are counted in decoded UTF-8 bytes, not silently clipped", async () => {
	const { cwd, run } = await setup();
	const file = join(cwd, "gb.log");
	await writeFile(file, Buffer.alloc(120000, Buffer.from([0x81, 0x30, 0x81, 0x30])));
	await appendFile(file, "\n");
	const block = Buffer.alloc(1024 * 1024, 97);
	for (let i = 0; i < 32; i++) await appendFile(file, block);
	const result = await run("gb.log", 1, 1);
	expect(result.details).toMatchObject({ truncation: { firstLineExceedsLimit: true, totalBytes: 60000 } });
});

it("legacy buffer sources support the same large text window", async () => {
	const bytes = Buffer.alloc(budget + 4, 97);
	bytes.write("\nok", budget + 1);
	const tool = createReadTool(import.meta.dirname, {
		operations: {
			async access() {},
			async readFile() {
				return bytes;
			},
		},
	});
	const result = await tool.execute({
		sessionId: "s",
		turnId: "t",
		toolCallId: "r",
		signal: new AbortController().signal,
		input: { path: "file.txt", offset: 2 },
	});
	expect(result.content[0]).toMatchObject({ text: "2:ok" });
});

it.each(["image.png", "doc.pdf", "SKILL.md"])("超预算的 %s 不得截断后交付", async (path) => {
	const { cwd, run } = await setup();
	const file = join(cwd, path);
	await writeFile(file, path.endsWith(".png") ? Buffer.from("89504e470d0a1a0a", "hex") : "header");
	await truncate(file, budget + 1);
	await expect(run(path, 1, 1)).rejects.toMatchObject(tooLarge);
});
