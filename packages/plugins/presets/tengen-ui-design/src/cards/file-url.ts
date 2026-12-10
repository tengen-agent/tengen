/** Map an absolute local path to the privileged tengen-file:// scheme (ADR-0027). */
export function toTengenFileUrl(path: string): string {
	const normalized = path.replaceAll("\\", "/");
	const prefix = normalized.startsWith("/") ? "" : "/";
	return `tengen-file://local${prefix}${encodeURI(normalized)}`;
}
