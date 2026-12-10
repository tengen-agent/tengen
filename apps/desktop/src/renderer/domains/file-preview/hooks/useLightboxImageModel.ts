import type { FilePreviewItem, LightboxImageViewProps } from "@tengen-agent/theme-ui/file-preview";
import { getExtension } from "@tengen-agent/theme-ui/file-preview/types";
import { useEffect, useState } from "react";

const MIME_MAP: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	bmp: "image/bmp",
	avif: "image/avif",
	ico: "image/x-icon",
};

export function useImageSrc(item: FilePreviewItem): { src: string; error: boolean } {
	const [src, setSrc] = useState("");
	const [error, setError] = useState(false);
	useEffect(() => {
		setSrc("");
		setError(false);
		let cancelled = false;
		if (item.url) {
			setSrc(item.url);
			return;
		}
		if (!item.path) {
			setError(true);
			return;
		}
		void window.tengen.fs
			.readFile(item.path)
			.then(({ content, encoding }) => {
				if (cancelled) return;
				const mime = MIME_MAP[getExtension(item.name)] ?? "image/png";
				if (encoding === "base64") {
					setSrc(`data:${mime};base64,${content}`);
				} else if (mime === "image/svg+xml" && !content.startsWith("data:")) {
					setSrc(`data:${mime};charset=utf-8,${encodeURIComponent(content)}`);
				} else {
					setSrc(content);
				}
			})
			.catch(() => {
				if (!cancelled) setError(true);
			});
		return () => {
			cancelled = true;
		};
	}, [item]);
	return { src, error };
}

export function useLightboxImageModel(item: FilePreviewItem, onClose: () => void): LightboxImageViewProps {
	const { src, error } = useImageSrc(item);
	return {
		src,
		error,
		alt: item.name,
		errorLabel: "无法加载此图片",
		onClose,
	};
}
