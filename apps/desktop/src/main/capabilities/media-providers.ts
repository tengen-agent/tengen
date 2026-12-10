import { bindCapability, type CapabilityRegistry } from "@tengen/capability-runtime";
import { type Disposable, DOMAIN_MEDIA_CAPABILITIES } from "@tengen-agent/capability-sdk";
import type { ArtifactStore } from "../artifacts/artifact-store.js";
import type { JobManager } from "../jobs/job-manager.js";
import { getAppLogger } from "../logger.js";
import { MediaArtifactStore } from "../media-generation/media-artifact-store.js";
import { MediaProviderRegistry } from "../media-generation/media-provider-registry.js";
import { migrateLegacyCustomImageProviders } from "../media-generation/migrate-custom-image-providers.js";
import { ModelConfigImageProviderBridge } from "../media-generation/model-config-image-provider-bridge.js";
import { getDesktopModelCredentialStore } from "../models/model-credential-store.js";
import { getDesktopModelSettingsService, onDesktopModelSettingsChanged } from "../models/model-settings-host.js";

const DOMAIN_MEDIA_PROVIDER_OWNER = "tengen.domain.media";
const log = getAppLogger("media-generation");

export interface DesktopMediaRuntime {
	readonly providers: MediaProviderRegistry;
	readonly artifacts: MediaArtifactStore;
}

// 走 Chromium 网络栈，跟随应用代理设置；lazy import 让本模块在无 electron 的单测里可加载。
const electronFetch = async (url: string, init: RequestInit): Promise<Response> => {
	const { net } = await import("electron");
	return net.fetch(url, init);
};

let desktopMediaRuntime: DesktopMediaRuntime | undefined;

export function getDesktopMediaRuntime(): DesktopMediaRuntime {
	if (!desktopMediaRuntime) throw new Error("Desktop media runtime is not initialized");
	return desktopMediaRuntime;
}

export function registerDesktopMediaProviders(
	registry: CapabilityRegistry,
	artifactStore: ArtifactStore,
	jobs: JobManager,
): Disposable {
	const providers = new MediaProviderRegistry(jobs, log);
	const artifacts = new MediaArtifactStore(artifactStore);
	const modelConfigImageBridge = new ModelConfigImageProviderBridge(providers, artifacts, {
		credentials: getDesktopModelCredentialStore(),
		fetch: electronFetch,
	});
	modelConfigImageBridge.sync();
	const unsubscribeModelSettings = onDesktopModelSettingsChanged(() => {
		modelConfigImageBridge.sync();
	});
	void migrateLegacyCustomImageProviders({
		modelsService: getDesktopModelSettingsService(),
	}).catch((error) => {
		log.warn("自动迁移存量自定义图片服务失败，将在下次启动重试", {
			error: error instanceof Error ? error.message : String(error),
		});
	});
	desktopMediaRuntime = { providers, artifacts };
	const capabilityRegistration = registry.registerOwner(DOMAIN_MEDIA_PROVIDER_OWNER, [
		bindCapability(DOMAIN_MEDIA_CAPABILITIES.LIST_PROVIDERS, {
			execute: async () => providers.listProviders(),
		}),
		bindCapability(DOMAIN_MEDIA_CAPABILITIES.SUBMIT, {
			execute: (input, context) => providers.submit(input, context.signal),
		}),
	]);
	return {
		dispose: () => {
			if (desktopMediaRuntime?.providers === providers) desktopMediaRuntime = undefined;
			unsubscribeModelSettings();
			capabilityRegistration.dispose();
			modelConfigImageBridge.dispose();
		},
	};
}
