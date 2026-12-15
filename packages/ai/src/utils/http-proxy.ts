import { currentProviderTransport } from "../provider-fetch.js";
import type { FetchFunction } from "../types.js";

/** OAuth 与浏览器会话分离，不携带模型供应商的自定义头或身份信息。 */
export const oauthFetch: FetchFunction = (input, init) => {
	const fetch = currentProviderTransport()?.fetchFor() ?? globalThis.fetch;
	return fetch(input, init);
};
