import { describe, expect, it } from "vitest";
import {
	FOLLOWUP_TASK_TOOL_DESCRIPTION,
	INTERRUPT_AGENT_TOOL_DESCRIPTION,
	SEND_MESSAGE_TOOL_DESCRIPTION,
	WAIT_AGENT_TOOL_DESCRIPTION,
} from "../src/composition/subagent/tools/index.js";
import { TASK_OUTPUT_TOOL_DESCRIPTION, TASK_STOP_TOOL_DESCRIPTION } from "../src/features/background-tasks/index.js";
import { createCurrentTimeTool } from "../src/features/current-time/index.js";
import { PROGRESS_TOOL_DESCRIPTION } from "../src/features/progress/index.js";
import { TODO_TOOL_DESCRIPTION } from "../src/features/todo/index.js";
import { MEMORY_TOOL_DESCRIPTION } from "../src/memory/memory-tool-description.js";
import { INVOKE_SKILL_TOOL_DESCRIPTION } from "../src/resources/skills/tool/description.js";
import {
	CODING_AGENT_READ_TOOL_DESCRIPTION,
	createCodingAgentCommandToolDescription,
} from "../src/tool-policy/platform-tool-descriptions.js";

describe("product tool description routing", () => {
	it("limits progress to substantive multi-step tool work and keeps label/summary tense-neutral", () => {
		expect(PROGRESS_TOOL_DESCRIPTION).toContain("multi-step work");
		expect(PROGRESS_TOOL_DESCRIPTION).toContain("Skip it for a single trivial lookup");
		expect(PROGRESS_TOOL_DESCRIPTION).toContain("regardless of the user's technical level");
		expect(PROGRESS_TOOL_DESCRIPTION).not.toContain("NOT a developer");
		expect(PROGRESS_TOOL_DESCRIPTION).toContain("tense-neutral verb-object phrase");
		expect(PROGRESS_TOOL_DESCRIPTION).not.toContain("`summary` is past tense");
	});

	it("distinguishes an execution todo from an informational plan", () => {
		expect(TODO_TOOL_DESCRIPTION).toContain("execute and track the work");
		expect(TODO_TOOL_DESCRIPTION).toContain("without executing it");
	});

	it("states the current-time timezone limitation", () => {
		const description = createCurrentTimeTool().description;
		expect(description).toContain("host system's current local date and time");
		expect(description).toContain("does not include a timezone identifier");
	});

	it("owns product routing for platform reads", () => {
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).toContain("42:const x = 1;");
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).toContain("PDFs: `read` returns pages as `--- Page n ---`");
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).toContain("pass `pages`");
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).not.toContain("extract_text_from_pdf");
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).not.toContain("render_pdf_page");
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).toContain(
			"exact skill name shown in the current available-skills list",
		);
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).not.toContain('invoke_skill(name="docx")');
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).toContain("`read` is the only tool needed for images");
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).toContain("converted to text by OCR automatically");
		expect(CODING_AGENT_READ_TOOL_DESCRIPTION).not.toContain("extract_text_from_img");
	});

	it("routes background task logs to task_output or read instead of the sandboxed shell", () => {
		expect(TASK_OUTPUT_TOOL_DESCRIPTION).toContain("after the app restarts");
		expect(TASK_OUTPUT_TOOL_DESCRIPTION).toContain("not shell commands such as cat or Get-Content");
	});

	it.each([
		["bash", createCodingAgentCommandToolDescription("bash")],
		["shell", createCodingAgentCommandToolDescription("shell")],
		["invoke_skill", INVOKE_SKILL_TOOL_DESCRIPTION],
		["task_output", TASK_OUTPUT_TOOL_DESCRIPTION],
		["task_stop", TASK_STOP_TOOL_DESCRIPTION],
		["memory", MEMORY_TOOL_DESCRIPTION],
		["send_message", SEND_MESSAGE_TOOL_DESCRIPTION],
		["followup_task", FOLLOWUP_TASK_TOOL_DESCRIPTION],
		["wait_agent", WAIT_AGENT_TOOL_DESCRIPTION],
		["interrupt_agent", INTERRUPT_AGENT_TOOL_DESCRIPTION],
	])("guides %s to pass a concise user-language call description", (_toolName, description) => {
		expect(description).toContain("`description`");
		expect(description).toContain("in the user's language");
	});
});
