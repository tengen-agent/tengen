import { diffChars, diffLines } from "diff";

const CODE_EXTENSIONS = new Set([
	"c",
	"cc",
	"cpp",
	"cs",
	"cts",
	"go",
	"h",
	"hpp",
	"java",
	"js",
	"json",
	"jsonc",
	"kt",
	"kts",
	"mjs",
	"mts",
	"py",
	"rs",
	"swift",
	"ts",
]);

interface StructureIssue {
	readonly offset: number;
	readonly message: string;
	readonly key: string;
}

interface StructureRegression {
	readonly method: "syntax" | "balance";
	readonly issue: StructureIssue;
}

/** Only use position mapping on files with existing diagnostics. Bound the character diff for large
 * rewrites; unchanged lines can still be aligned without a character-by-character comparison. */
function findNewIssue(
	before: string,
	after: string,
	previousIssues: readonly StructureIssue[],
	candidateIssues: readonly StructureIssue[],
): StructureIssue | undefined {
	if (candidateIssues.length === 0) return undefined;
	if (previousIssues.length === 0) return candidateIssues[0];

	const previous = new Set(previousIssues.map((issue) => `${issue.offset}:${issue.key}`));
	const changes = diffChars(before, after, { maxEditLength: 1024 }) ?? diffLines(before, after);
	let previousOffset = 0;
	let candidateOffset = 0;
	let diagnosticIndex = 0;
	for (const change of changes) {
		const length = change.value.length;
		if (!change.removed) {
			while (diagnosticIndex < candidateIssues.length) {
				const issue = candidateIssues[diagnosticIndex];
				if (issue.offset >= candidateOffset + length) break;
				const mappedOffset = previousOffset + issue.offset - candidateOffset;
				if (change.added || !previous.has(`${mappedOffset}:${issue.key}`)) return issue;
				diagnosticIndex++;
			}
			candidateOffset += length;
		}
		if (!change.added) previousOffset += length;
	}

	// An existing diagnostic at EOF can move even if the last line is edited.
	return candidateIssues.slice(diagnosticIndex).find((issue) => !previous.has(`${before.length}:${issue.key}`));
}

async function detectJsxRegression(
	before: string,
	after: string,
	extension: "jsx" | "tsx",
): Promise<StructureRegression | undefined> {
	const ts = (await import("@typescript/typescript6")).default;
	const name = `/edit.${extension}`;
	const options = { allowJs: true, jsx: ts.JsxEmit.Preserve, noLib: true, noResolve: true, types: [] };
	const diagnose = (text: string): StructureIssue[] => {
		const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
		// The edit guard parses a single file; it must not read the user's project or resolve imports.
		const program = ts.createProgram([name], options, {
			getSourceFile: (fileName) => (fileName === name ? source : undefined),
			fileExists: (fileName) => fileName === name,
			readFile: (fileName) => (fileName === name ? text : undefined),
			getCurrentDirectory: () => "/",
			getCanonicalFileName: (fileName) => fileName,
			getDefaultLibFileName: () => "",
			getNewLine: () => "\n",
			useCaseSensitiveFileNames: () => true,
			writeFile: () => {
				throw new Error("The edit syntax check must not emit files");
			},
		});
		return program
			.getSyntacticDiagnostics(source)
			.map((diagnostic) => {
				const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
				return { offset: diagnostic.start ?? text.length, key: `TS${diagnostic.code}:${message}`, message };
			})
			.sort((left, right) => left.offset - right.offset);
	};

	const candidateIssues = diagnose(after);
	if (candidateIssues.length === 0) return undefined;
	const issue = findNewIssue(before, after, diagnose(before), candidateIssues);
	return issue && { method: "syntax", issue };
}

const OPENERS = { "}": "{", "]": "[", ")": "(" } as const;
type Opener = (typeof OPENERS)[keyof typeof OPENERS];

interface DelimiterIssue extends StructureIssue {
	readonly opener: Opener;
	readonly unclosed: boolean;
}

/** Other source formats retain the comparative delimiter check, not language-specific parsing. */
function analyzeDelimiters(text: string): DelimiterIssue[] {
	const masked = text.replace(
		/(?:\/(?![*/])(?:\\.|[^/\\\n])+\/[dgimsuvy]*)|(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*)|(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g,
		(match) => match.replace(/[^\n]/g, " "),
	);
	const open: { opener: Opener; offset: number }[] = [];
	const issues: DelimiterIssue[] = [];
	for (let offset = 0; offset < masked.length; offset++) {
		const character = masked[offset];
		if (character === "{" || character === "[" || character === "(") {
			open.push({ opener: character, offset });
		} else if (character === "}" || character === "]" || character === ")") {
			const opener = OPENERS[character];
			let match = open.length - 1;
			while (match >= 0 && open[match].opener !== opener) match--;
			if (match === -1) {
				issues.push({
					opener,
					offset,
					unclosed: false,
					key: character,
					message: `\`${character}\` closes nothing`,
				});
			} else {
				open.length = match;
			}
		}
	}
	for (const { opener, offset } of open) {
		issues.push({ opener, offset, unclosed: true, key: opener, message: `\`${opener}\` is never closed` });
	}
	return issues.sort((left, right) => left.offset - right.offset);
}

export async function detectStructuralRegression(
	before: string,
	after: string,
	path: string,
): Promise<StructureRegression | undefined> {
	const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	if (extension === "jsx" || extension === "tsx") return detectJsxRegression(before, after, extension);
	if (!CODE_EXTENSIONS.has(extension)) return undefined;

	const previous = analyzeDelimiters(before);
	const candidate = analyzeDelimiters(after);
	for (const opener of ["{", "[", "("] as const) {
		for (const unclosed of [true, false]) {
			const matching = (issue: DelimiterIssue) => issue.opener === opener && issue.unclosed === unclosed;
			const previousIssues = previous.filter(matching);
			const candidateIssues = candidate.filter(matching);
			if (candidateIssues.length <= previousIssues.length) continue;
			const issue = findNewIssue(before, after, previousIssues, candidateIssues);
			if (issue) return { method: "balance", issue };
		}
	}
	return undefined;
}
