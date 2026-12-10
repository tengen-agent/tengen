import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "../../shared/notification-preferences.js";
import type { DesktopConfig, DesktopConfigUpdater } from "../config/desktop-config-store.js";
import type { CredentialRef, CredentialVault } from "../credentials/credential-vault.js";
import type { ModelCredentialStore } from "../models/model-credential-store.js";
import { ModelSettingsService, type ModelsConfig } from "../models/model-settings-service.js";
import { migrateLegacyCustomImageProviders } from "./migrate-custom-image-providers.js";

vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

class MemoryVault implements Pick<CredentialVault, "get" | "put" | "remove" | "has" | "isAvailable"> {
	readonly store = new Map<string, string>();
	available = true;

	private key(ref: CredentialRef): string {
		return `${ref.namespace}:${ref.ownerId}:${ref.name}`;
	}

	isAvailable(): boolean {
		return this.available;
	}

	has(ref: CredentialRef): boolean {
		return this.store.has(this.key(ref));
	}

	get(ref: CredentialRef): string | undefined {
		return this.store.get(this.key(ref));
	}

	put(ref: CredentialRef, value: string): void {
		this.store.set(this.key(ref), value);
	}

	remove(ref: CredentialRef): void {
		this.store.delete(this.key(ref));
	}
}

class MemoryModelCredentials implements ModelCredentialStore {
	readonly store = new Map<string, string>();
	available = true;

	isAvailable(): boolean {
		return this.available;
	}

	has(credentialRef: string): boolean {
		return this.store.has(credentialRef);
	}

	get(credentialRef: string): string | undefined {
		return this.store.get(credentialRef);
	}

	set(credentialRef: string, value: string): void {
		if (!this.available) throw new Error("Secure storage unavailable");
		this.store.set(credentialRef, value);
	}

	remove(credentialRef: string): void {
		this.store.delete(credentialRef);
	}
}

describe("migrateLegacyCustomImageProviders", () => {
	let directory: string;
	let storePath: string;
	let vault: MemoryVault;
	let modelCredentials: MemoryModelCredentials;
	let modelsConfig: ModelsConfig;
	let desktopConfig: DesktopConfig;
	let modelsService: ModelSettingsService;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "tengen-migrate-img-"));
		storePath = join(directory, "custom-image-providers.json");
		vault = new MemoryVault();
		modelCredentials = new MemoryModelCredentials();
		modelsConfig = {
			providers: {
				Existing: {
					displayName: "Existing",
					api: "openai-completions",
					baseUrl: "https://chat.example.com/v1",
					credentialRef: "existing-cred",
					models: [{ id: "gpt-5" }],
				},
			},
		};
		modelCredentials.store.set("existing-cred", "sk-existing-chat-key");
		desktopConfig = {
			schemaVersion: 1,
			projects: [],
			archivedProjects: [],
			workspacePath: directory,
			defaultExecutionMode: "full-access",
			defaultAgentMode: "auto",
			debugMode: false,
			notificationsEnabled: true,
			notificationPreferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
			imageGeneration: {},
		};
		modelsService = new ModelSettingsService({
			readConfig: async () => modelsConfig,
			writeConfig: async (next) => {
				modelsConfig = next;
			},
			refreshRegistry: async () => undefined,
			credentials: modelCredentials,
		});
	});

	const applyDesktopUpdate = async (updater: DesktopConfigUpdater): Promise<DesktopConfig> => {
		desktopConfig = await updater(desktopConfig);
		return desktopConfig;
	};

	afterEach(() => {
		rmSync(directory, { recursive: true, force: true });
	});

	it("returns zero when legacy store file does not exist", async () => {
		const result = await migrateLegacyCustomImageProviders({
			storePath,
			vault,
			modelsService,
			updateConfig: applyDesktopUpdate,
		});

		expect(result).toEqual({ migratedCount: 0, providerIdMap: {} });
	});

	it("migrates entries, encrypted keys, env refs, and desktop routes then cleans up legacy artifacts", async () => {
		writeFileSync(
			storePath,
			JSON.stringify({
				schemaVersion: 1,
				providers: [
					{
						id: "id-openai-1",
						name: "My Images",
						protocol: "openai-images",
						baseUrl: "https://images.example.com/v1",
						model: "gpt-image-1.5",
						supportsTextToImage: true,
						supportsImageToImage: true,
					},
					{
						id: "id-gemini-2",
						name: "Existing",
						protocol: "google-gemini",
						baseUrl: "https://generativelanguage.googleapis.com/v1beta",
						model: "gemini-2.5-flash-image",
						supportsTextToImage: true,
						supportsImageToImage: false,
					},
					{
						id: "id-resp-3",
						name: "Relay/Responses",
						protocol: "openai-responses",
						baseUrl: "https://relay.example.com/v1",
						model: "gpt-5",
						supportsTextToImage: true,
						supportsImageToImage: true,
					},
				],
			}),
			"utf8",
		);
		vault.put({ namespace: "image-providers", ownerId: "id-openai-1", name: "api-key" }, "sk-img-secret-1");
		vault.put({ namespace: "image-providers", ownerId: "id-gemini-2", name: "api-key" }, "GEMINI_API_KEY");
		vault.put({ namespace: "image-providers", ownerId: "id-resp-3", name: "api-key" }, "$RELAY_TOKEN");
		desktopConfig.imageGeneration = {
			textToImageProviderId: "custom-openai:id-openai-1",
			textToImageModelId: "gpt-image-1.5",
			imageToImageProviderId: "custom-openai:id-gemini-2",
		};

		const result = await migrateLegacyCustomImageProviders({
			storePath,
			vault,
			modelsService,
			updateConfig: applyDesktopUpdate,
		});

		expect(result.migratedCount).toBe(3);
		expect(result.providerIdMap).toEqual({
			"custom-openai:id-openai-1": "model-config:My Images",
			"custom-openai:id-gemini-2": "model-config:Existing-id-gemin",
			"custom-openai:id-resp-3": "model-config:Relay-Responses",
		});

		// 既有服务商及其凭据保持完好，且新明文密钥不落 models.json。
		expect(modelsConfig.providers.Existing?.credentialRef).toBe("existing-cred");
		expect(modelCredentials.get("existing-cred")).toBe("sk-existing-chat-key");
		expect(JSON.stringify(modelsConfig)).not.toContain("sk-img-secret-1");

		const migratedOpenAi = modelsConfig.providers["My Images"];
		expect(migratedOpenAi).toMatchObject({
			displayName: "My Images",
			api: "openai-images",
			baseUrl: "https://images.example.com/v1",
			models: [
				{
					id: "gpt-image-1.5",
					imageGeneration: { textToImage: true, imageToImage: true, protocol: "openai-images" },
				},
			],
		});
		expect(migratedOpenAi?.credentialRef).toBeTruthy();
		expect(modelCredentials.get(migratedOpenAi!.credentialRef!)).toBe("sk-img-secret-1");

		// 名称与既有服务商冲突时自动避让；Gemini 生图映射为 google-gemini-images 且保留环境变量名。
		expect(modelsConfig.providers["Existing-id-gemin"]).toEqual({
			displayName: "Existing",
			api: "google-gemini-images",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			apiKey: "GEMINI_API_KEY",
			models: [
				{
					id: "gemini-2.5-flash-image",
					imageGeneration: { textToImage: true, protocol: "google-gemini" },
				},
			],
		});

		// 含斜杠的名称自动清洗；$VAR 被规范化为 env:VAR。
		expect(modelsConfig.providers["Relay-Responses"]).toEqual({
			displayName: "Relay/Responses",
			api: "openai-responses",
			baseUrl: "https://relay.example.com/v1",
			apiKey: "env:RELAY_TOKEN",
			models: [
				{
					id: "gpt-5",
					imageGeneration: { textToImage: true, imageToImage: true, protocol: "openai-responses" },
				},
			],
		});

		// desktop-config.json 的图片路由同步改写为 model-config:*。
		expect(desktopConfig.imageGeneration).toEqual({
			textToImageProviderId: "model-config:My Images",
			textToImageModelId: "gpt-image-1.5",
			imageToImageProviderId: "model-config:Existing-id-gemin",
			imageToImageModelId: "gemini-2.5-flash-image",
		});

		// 迁移成功后清理旧文件与旧 Vault 密钥，且再次运行幂等。
		expect(existsSync(storePath)).toBe(false);
		expect(vault.has({ namespace: "image-providers", ownerId: "id-openai-1", name: "api-key" })).toBe(false);
		expect(vault.has({ namespace: "image-providers", ownerId: "id-gemini-2", name: "api-key" })).toBe(false);
		expect(vault.has({ namespace: "image-providers", ownerId: "id-resp-3", name: "api-key" })).toBe(false);

		const secondRun = await migrateLegacyCustomImageProviders({
			storePath,
			vault,
			modelsService,
			updateConfig: applyDesktopUpdate,
		});
		expect(secondRun.migratedCount).toBe(0);
	});

	it("keeps legacy store and vault intact when credential storage is unavailable", async () => {
		writeFileSync(
			storePath,
			JSON.stringify({
				schemaVersion: 1,
				providers: [
					{
						id: "id-1",
						name: "Locked",
						baseUrl: "https://images.example.com/v1",
						model: "gpt-image-1",
						supportsTextToImage: true,
						supportsImageToImage: false,
					},
				],
			}),
			"utf8",
		);
		vault.put({ namespace: "image-providers", ownerId: "id-1", name: "api-key" }, "sk-secret");
		modelCredentials.available = false;

		await expect(
			migrateLegacyCustomImageProviders({
				storePath,
				vault,
				modelsService,
				updateConfig: applyDesktopUpdate,
			}),
		).rejects.toThrow("Secure storage unavailable");

		expect(existsSync(storePath)).toBe(true);
		expect(readFileSync(storePath, "utf8")).toContain("Locked");
		expect(vault.get({ namespace: "image-providers", ownerId: "id-1", name: "api-key" })).toBe("sk-secret");
		expect(modelsConfig.providers.Locked).toBeUndefined();
	});
});
