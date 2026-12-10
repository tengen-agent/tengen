import type { InstalledPlugin } from "@preload/api";
import type { Disposable, PluginServiceApi } from "@tengen-agent/plugin-sdk";

export function createPluginServiceApi(
	plugin: InstalledPlugin,
	capabilitySessionId: string,
	disposers: Array<() => void>,
): PluginServiceApi {
	let active = true;
	// 先关闭 API 门面，即使后续某个本地 disposer 失败也不能让旧 activation 继续跨 IPC 调用。
	disposers.unshift(() => {
		active = false;
	});
	const assertActive = (): void => {
		if (!active) throw activationAbortError();
	};
	const invoke = <T>(operation: () => Promise<T>): Promise<T> => {
		if (!active) return Promise.reject(activationAbortError());
		return operation();
	};
	const assertDeclared = (serviceId: string): string => {
		if (!plugin.serviceProviders?.some((service) => service.id === serviceId)) {
			throw new Error(`Plugin ${plugin.id} service not declared: ${serviceId}`);
		}
		return serviceId;
	};
	return {
		getPlatform: () => invoke(() => window.tengen.plugins.getServicePlatform(capabilitySessionId)),
		getStatus: (serviceId) =>
			invoke(() => window.tengen.plugins.getServiceStatus(capabilitySessionId, assertDeclared(serviceId))),
		install: (serviceId, artifacts) =>
			invoke(() => window.tengen.plugins.installService(capabilitySessionId, assertDeclared(serviceId), artifacts)),
		start: (serviceId) =>
			invoke(() => window.tengen.plugins.startService(capabilitySessionId, assertDeclared(serviceId))),
		stop: (serviceId) =>
			invoke(() => window.tengen.plugins.stopService(capabilitySessionId, assertDeclared(serviceId))),
		restart: (serviceId) =>
			invoke(() => window.tengen.plugins.restartService(capabilitySessionId, assertDeclared(serviceId))),
		connection: (serviceId, credentialId) =>
			invoke(() =>
				window.tengen.plugins.getServiceConnection(capabilitySessionId, assertDeclared(serviceId), credentialId),
			),
		request: (serviceId, request) =>
			invoke(() => window.tengen.plugins.requestService(capabilitySessionId, assertDeclared(serviceId), request)),
		readDataFile: (serviceId, path, encoding) =>
			invoke(() =>
				window.tengen.plugins.readServiceDataFile(capabilitySessionId, assertDeclared(serviceId), path, encoding),
			),
		writeDataFile: (serviceId, path, data, encoding) =>
			invoke(() =>
				window.tengen.plugins.writeServiceDataFile(
					capabilitySessionId,
					assertDeclared(serviceId),
					path,
					data,
					encoding,
				),
			),
		reportReady: (serviceId, ready) =>
			invoke(() => window.tengen.plugins.reportServiceReady(capabilitySessionId, assertDeclared(serviceId), ready)),
		onStatusChange: (listener): Disposable => {
			assertActive();
			const unsubscribe = window.tengen.plugins.onServiceStatusChanged((event) => {
				if (event.pluginId === plugin.id) listener(event.status);
			});
			disposers.push(unsubscribe);
			return { dispose: unsubscribe };
		},
	};
}

function activationAbortError(): Error {
	const error = new Error("Plugin activation is no longer active");
	error.name = "AbortError";
	return error;
}
