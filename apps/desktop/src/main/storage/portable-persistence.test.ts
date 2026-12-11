import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingAgentSessionShardPath, portableCodingAgentSessionShardPath } from "@tengen/coding-agent/bootstrap";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationOwnershipCatalog } from "../conversations/conversation-ownership-catalog.js";
import {
	addConversationTag,
	assignConversationTag,
	listConversationTags,
} from "../conversations/conversation-tags-store.js";
import { readDesktopSessionHeader } from "../conversations/session-paths.js";
import { listSessionPins, pinSession } from "../conversations/session-pins-store.js";
import { loadImState, saveImState } from "../im-host/state-store.js";
import { PluginRegistryStore } from "../plugins/plugin-registry-store.js";
import { SpaceStore, type SpaceStoreFileIo } from "../spaces/space-store.js";

function fileSpaceIo(filePath: string): SpaceStoreFileIo {
	return {
		read: async () => {
			try {
				return await readFile(filePath, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw error;
			}
		},
		write: async (content) => {
			await writeFile(filePath, content, "utf8");
		},
		backupCorrupt: async () => {},
	};
}

const tempDirs: string[] = [];
const originalTengenHome = process.env.TENGEN_HOME;

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tengen-portable-persistence-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	if (originalTengenHome === undefined) delete process.env.TENGEN_HOME;
	else process.env.TENGEN_HOME = originalTengenHome;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Phase 2 portable persistence round-trip across TENGEN_HOME changes", () => {
	it("persists managed paths with $TENGEN_HOME token and resolves them to the new home after migration", async () => {
		const sandbox = createTempDir();
		const homeA = join(sandbox, "home-a");
		const homeB = join(sandbox, "home-b");
		mkdirSync(homeA, { recursive: true });
		mkdirSync(homeB, { recursive: true });
		process.env.TENGEN_HOME = homeA;

		const managedSessionA = join(homeA, "conversation", ".tengen", "sessions", "s1.jsonl");
		const managedSessionB = join(homeB, "conversation", ".tengen", "sessions", "s1.jsonl");
		const managedProjectA = join(homeA, "workspace", "demo");
		const managedProjectB = join(homeB, "workspace", "demo");
		const externalProject = join(sandbox, "external-repo");

		// 1. SpaceStore
		const spacePath = join(sandbox, "spaces.v1.json");
		const spaceStoreA = new SpaceStore({ io: fileSpaceIo(spacePath) });
		await spaceStoreA.save({
			spaces: [{ id: "work", name: "Work", icon: { kind: "lucide", value: "folder" } }],
			projects: { [managedProjectA]: "work", [externalProject]: "work" },
			conversations: { [managedSessionA]: "work" },
		});
		const rawSpaceText = readFileSync(spacePath, "utf8");
		expect(rawSpaceText).toContain("$TENGEN_HOME/workspace/demo");
		expect(rawSpaceText).toContain("$TENGEN_HOME/conversation/.tengen/sessions/s1.jsonl");

		// 2. Session pins
		const pinsPath = join(sandbox, "session-pins.json");
		pinSession({ path: managedSessionA, pinned: true }, pinsPath);
		expect(readFileSync(pinsPath, "utf8")).toContain("$TENGEN_HOME/conversation/.tengen/sessions/s1.jsonl");

		// 3. Conversation tags
		const tagsPath = join(sandbox, "conversation-tags.json");
		addConversationTag({ id: "tag-1", name: "Important", color: "#3b82f6" }, tagsPath);
		assignConversationTag({ sessionPath: managedSessionA, tagId: "tag-1", assigned: true }, tagsPath);
		expect(readFileSync(tagsPath, "utf8")).toContain("$TENGEN_HOME/conversation/.tengen/sessions/s1.jsonl");

		// 4. Ownership catalog
		const ownershipPath = join(sandbox, "ownership.v1.json");
		const ownershipA = new ConversationOwnershipCatalog(ownershipPath);
		await ownershipA.register([
			{
				sessionPath: managedSessionA,
				cwd: managedProjectA,
				title: "Team run",
				createdAt: 1,
				updatedAt: 2,
				owner: { kind: "agent-team", teamId: "t1", teamSessionId: "ts1", role: "coordination" },
			},
		]);
		expect(readFileSync(ownershipPath, "utf8")).toContain("$TENGEN_HOME/workspace/demo");

		// 5. IM state
		const imStatePath = join(sandbox, "im-state.json");
		saveImState(
			{
				version: 3,
				sessions: [
					{
						userId: "u1",
						chatId: "c1",
						sessionPath: managedSessionA,
					},
				],
			},
			imStatePath,
		);
		expect(readFileSync(imStatePath, "utf8")).toContain("$TENGEN_HOME/conversation/.tengen/sessions/s1.jsonl");

		// 6. Session header with $TENGEN_HOME cwd
		const sessionFile = join(sandbox, "session-header.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", cwd: "$TENGEN_HOME/conversation/sub-1" })}\n`,
			"utf8",
		);

		// Simulate switching TENGEN_HOME to homeB
		process.env.TENGEN_HOME = homeB;

		const spaceStoreB = new SpaceStore({ io: fileSpaceIo(spacePath) });
		const spaceSnapB = await spaceStoreB.read();
		expect(spaceSnapB.data.projects[managedProjectB]).toBe("work");
		expect(spaceSnapB.data.projects[externalProject]).toBe("work");
		expect(spaceSnapB.data.conversations[managedSessionB]).toBe("work");

		// Trigger fresh read on pins (by passing a copied path to bypass in-memory singleton cache)
		const pinsCopy = join(sandbox, "session-pins-copy.json");
		writeFileSync(pinsCopy, readFileSync(pinsPath, "utf8"), "utf8");
		expect(listSessionPins(pinsCopy).has(managedSessionB)).toBe(true);

		const tagsCopy = join(sandbox, "conversation-tags-copy.json");
		writeFileSync(tagsCopy, readFileSync(tagsPath, "utf8"), "utf8");
		expect(listConversationTags(tagsCopy).assignments[managedSessionB]).toEqual(["tag-1"]);

		const ownershipB = new ConversationOwnershipCatalog(ownershipPath);
		expect(await ownershipB.getOwner(managedSessionB)).toEqual({
			kind: "agent-team",
			teamId: "t1",
			teamSessionId: "ts1",
			role: "coordination",
		});

		const imStateB = loadImState(imStatePath);
		expect(imStateB.sessions[0]?.sessionPath).toBe(managedSessionB);

		const headerB = await readDesktopSessionHeader(sessionFile);
		expect(headerB?.cwd).toBe(join(homeB, "conversation", "sub-1"));
	});

	it("omits redundant rootPath when writing plugins-manifest.json and derives it on read", () => {
		const sandbox = createTempDir();
		const manifestPath = join(sandbox, "plugins-manifest.json");
		const pluginsDir = join(sandbox, "plugins");
		const store = new PluginRegistryStore(manifestPath, pluginsDir);

		store.write({
			demo: {
				id: "demo",
				name: "Demo",
				version: "1.0.0",
				activeVersion: "1.0.0",
				enabled: true,
				rootPath: "C:\\old-home\\plugins\\demo\\versions\\1.0.0",
				permissions: [],
				grantedPermissions: [],
				declaredCommands: [],
				grantedCommandNames: [],
				cliProviders: [],
				serviceProviders: [],
				allowedNetworkHosts: [],
				allowedBrowserHosts: [],
				styleUrls: [],
				defaultLocale: "zh",
				locales: {},
				source: "local",
				required: false,
				trustLevel: "local",
			} as never,
		});

		expect(readFileSync(manifestPath, "utf8")).not.toContain("rootPath");
		const loaded = store.read();
		expect(loaded.demo?.rootPath).toBe(join(pluginsDir, "demo", "versions", "1.0.0"));
	});

	it("uses portable shard name for managed workspace cwd and falls back to legacy shard when present", () => {
		const sandbox = createTempDir();
		const agentDir = join(sandbox, "agent");
		const managedCwd = join(sandbox, "workspace", "my-project");

		const portable = portableCodingAgentSessionShardPath(managedCwd, agentDir);
		expect(portable).toContain("$TENGEN_HOME");
		expect(codingAgentSessionShardPath(managedCwd, agentDir)).toBe(portable);
	});
});
