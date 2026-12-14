import { cn } from "@tengen-agent/ui/utils";
import { memo, type Ref, useLayoutEffect, useRef } from "react";

/**
 * Solar Linear © 480 Design, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).
 * https://www.figma.com/community/file/1166831539721848736 · @iconify-json/solar 1.2.18
 * 按 24×24 原图简化路径、拆分笔画。常驻动画由宿主统一驱动，不在每个图标内创建循环。
 */
type SolarKind =
	| "model"
	| "thinking"
	| "read"
	| "write"
	| "edit"
	| "shell"
	| "search"
	| "glob"
	| "tree"
	| "codemode"
	| "skill"
	| "todo"
	| "completed"
	| "error"
	| "cancelled"
	| "tool";

export type ExecutionIconKind = SolarKind | `icon-[${string}]`;

interface ExecutionIconProps {
	readonly kind: ExecutionIconKind;
	readonly active?: boolean;
	readonly className?: string;
}

const SQUIRCLE = "M12 22C7.29 22 4.93 22 3.46 20.54S2 16.71 2 12S2 4.93 3.46 3.46S7.29 2 12 2S19.07 2 20.54 3.46S22 7.29 22 12S22 19.07 20.54 20.54S16.71 22 12 22Z";
const PENCIL = "M14.36 4.08L15.29 3.15A3.93 3.93 0 0 1 20.85 8.71L19.92 9.64M14.36 4.08S14.48 6.05 16.21 7.79S19.92 9.64 19.92 9.64M19.92 9.64L11.4 18.16C10.24 19.32 9.75 19.83 7.48 20.58L3.4 21.95A1.06 1.06 0 0 1 2.05 20.6L3.42 16.52C4.17 14.25 4.68 13.76 5.84 12.6L14.36 4.08M4.2 21.68L2.32 19.8";
const TREE_FOLDER = "M12.85 4.1C12.85 2.43 13.37 2 15.11 2C16.12 2 16.22 2.16 16.97 2.85C17.85 3.67 17.98 3.7 19.18 3.7C21.47 3.7 22 3.9 22 6.16V7.1C22 10.2 21.7 10.5 18.34 10.5H16.51C13.16 10.5 12.85 10.2 12.85 7.1Z";
const STAR = "M0-2.5L.75-.75L2.5 0L.75.75L0 2.5L-.75.75L-2.5 0L-.75-.75Z";
// 写入时右上角留给铅笔，读取时补齐整个轮廓。
const DOCUMENT = "M19.83 3.17C18.66 2 16.77 2 13 2H11C7.23 2 5.34 2 4.17 3.17S3 6.23 3 10V14C3 17.77 3 19.66 4.17 20.83S7.23 22 11 22H13C16.77 22 18.66 22 19.83 20.83";
const READ_DOCUMENT = `${DOCUMENT}S21 17.77 21 14V10C21 6.23 21 4.34 19.83 3.17Z`;
const WRITE_DOCUMENT = `${DOCUMENT}C20.77 19.89 20.96 18.48 20.99 16`;

function strokes(kind: SolarKind, active: boolean, check: Ref<SVGPathElement>) {
	const part = (name: string) => (active ? `execution-${name}` : undefined);
	switch (kind) {
		case "model":
			return (
				<>
					<path d="M22 12A10 10 0 0 1 7.55 20.96C7.19 20.78 6.78 20.72 6.4 20.82L4.17 21.42C3.21 21.68 2.32 20.79 2.58 19.83L3.18 17.6C3.28 17.22 3.22 16.81 3.04 16.45A10 10 0 1 1 22 12Z" />
					<g strokeWidth="2">
						<path className={part("dot-1")} d="M8 12h.01" />
						<path className={part("dot-2")} d="M12 12h.01" />
						<path className={part("dot-3")} d="M16 12h.01" />
					</g>
				</>
			);
		case "thinking":
			return (
				<>
					<path d="M14.5 19.5H9.5M14.5 19.5C14.5 17.5 14.5 17.33 17 15.09A7.5 7.5 0 1 0 7 15.09C9.5 17.33 9.5 17.5 9.5 19.5C9.5 21.5 10 22 12 22S14.5 21.5 14.5 19.5Z" />
					<path className={part("bolt")} d="M12.79 8.5L10.64 11.5H13.64L11.5 14.5" />
				</>
			);
		case "read":
		case "write":
			return (
				<>
					<path d={kind === "read" ? READ_DOCUMENT : WRITE_DOCUMENT} />
					<g transform="translate(8 0)">
						<path className={part("line-1")} d={kind === "read" ? "M0 8H8" : "M0 9H6.5"} />
						<path className={part("line-2")} d={kind === "read" ? "M0 12H8" : "M0 13H2.5"} />
						<path className={part("line-3")} d={kind === "read" ? "M0 16H5" : "M0 17H1.5"} />
					</g>
					{kind === "write" && (
						<g transform="translate(11 6) scale(.5)">
							<path className={part("pencil")} style={{ transformOrigin: "center" }} strokeWidth="3" d={PENCIL} />
						</g>
					)}
				</>
			);
		case "edit":
			return <path className={part("pencil")} style={{ transformOrigin: "center" }} d={PENCIL} />;
		case "shell":
			return (
				<>
					<path d={SQUIRCLE} />
					<path d="M7 10C8.52 11.26 9.16 11.8 9.16 12.5S8.52 13.74 7 15" />
					<path className={part("cursor")} d="M12 15H17" />
				</>
			);
		case "search":
			return (
				<g className={part("scan")}>
					<circle cx="11.5" cy="11.5" r="9.5" />
					<path d="M18.22 18.22L22 22" />
				</g>
			);
		case "glob":
			return (
				<>
					<path d="M11 4L10.45 3.45C9.15 2.15 8.86 2 6.95 2C3.07 2 2 3.06 2 6.95V14C2 17.77 2 19.66 3.17 20.83S6.23 22 10 22H14C17.77 22 19.66 22 20.83 20.83S22 17.77 22 14V11.8C22 6.54 21.45 6 16.2 6C13.25 6 13 6 11 4Z" />
					<g className={part("scan")}>
						<circle cx="11.75" cy="13.76" r="3" />
						<path d="M13.87 15.88L15.25 17.26" />
					</g>
				</>
			);
		case "tree":
			return (
				<>
					<path d="M2 2V14.39C2 17.08 3.85 17.75 4.78 17.75H9M2 2.96C2.03 5.59 3.86 6.25 4.78 6.25H9" />
					<path className={part("node-1")} d={TREE_FOLDER} />
					<g transform="translate(0 11.5)">
						<path className={part("node-2")} d={TREE_FOLDER} />
					</g>
				</>
			);
		case "codemode":
			return (
				<>
					<path className={part("left")} d="M7 7.83L5.3 9.36C3.76 10.74 2.99 11.44 2.99 12.33S3.76 13.91 5.3 15.3L7 16.83" />
					<path className={part("pulse")} d="M14 5L10 19.83" />
					<path className={part("right")} d="M17 7.83L18.7 9.36C20.24 10.74 21.01 11.44 21.01 12.33S20.24 13.91 18.7 15.3L17 16.83" />
				</>
			);
		case "skill":
			return (
				<>
					<path d="M20.16 20.16A2.89 2.89 0 0 1 16.08 20.16L3.84 7.92A2.89 2.89 0 0 1 7.92 3.84L20.16 16.08A2.89 2.89 0 0 1 20.16 20.16ZM6 10L10 6" />
					<path className={part("star-1")} transform="translate(16.55 4.56)" d={STAR} strokeWidth="1" />
					<path className={part("star-2")} transform="translate(20.42 10.41) scale(.6)" d={STAR} />
					<path className={part("star-3")} transform="translate(5.58 16.59) scale(.6)" d={STAR} />
				</>
			);
		case "todo":
			return (
				<>
					<path d={SQUIRCLE} />
					<path className={part("node-1")} d="M6 8.8L7.14 10L10 7" />
					<path className={part("node-2")} d="M6 15.8L7.14 17L10 14" />
					<path d="M13 9H18M13 16H18" />
				</>
			);
		case "tool":
			return (
				<>
					<path d="M3 12.41C3 17.21 3.1 17.39 7.16 19.79L7.84 20.2C11.91 22.6 12.09 22.6 16.16 20.2L16.84 19.79C20.9 17.39 21 17.21 21 12.41V11.59C21 6.79 20.9 6.61 16.84 4.21L16.16 3.8C12.09 1.4 11.91 1.4 7.84 3.8L7.16 4.21C3.1 6.61 3 6.79 3 11.59Z" />
					<circle className={part("pulse")} cx="12" cy="12" r="3" />
				</>
			);
		case "completed":
		case "error":
		case "cancelled":
			return (
				<>
					<circle cx="12" cy="12" r="10" />
					{kind === "completed" && <path ref={check} pathLength="1" d="M8.5 12.5L10.5 14.5L15.5 9.5" />}
					{kind === "error" && <path d="M12 7V13M12 16h.01" />}
					{kind === "cancelled" && <path d="M14.5 9.5L9.5 14.5M9.5 9.5L14.5 14.5" />}
				</>
			);
	}
}

function isIconClass(kind: ExecutionIconKind): kind is `icon-[${string}]` {
	return kind.startsWith("icon-[");
}

export const ExecutionIcon = memo(function ExecutionIcon({ kind, active = false, className }: ExecutionIconProps) {
	const check = useRef<SVGPathElement>(null);
	const previousKind = useRef(kind);
	useLayoutEffect(() => {
		// 初次挂载就是完成态（历史、展开、导出）时不播放。
		const previous = previousKind.current;
		previousKind.current = kind;
		if (kind !== "completed" || previous === "completed" || previous === "cancelled" || previous === "error") return;
		if (!check.current?.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
		const drawing = check.current.animate(
			[
				{ strokeDasharray: "1 1", strokeDashoffset: 1 },
				{ strokeDasharray: "1 1", strokeDashoffset: 0 },
			],
			{ duration: 240, easing: "ease-out" },
		);
		return () => drawing.cancel();
	}, [kind]);

	const props = {
		"aria-hidden": true,
		"data-execution-icon": kind,
		"data-active": active || undefined,
		className: cn("size-3.5 shrink-0", className),
	};
	if (isIconClass(kind)) {
		return <span {...props} className={cn(kind, props.className, active && "execution-pulse")} />;
	}
	return (
		<svg
			{...props}
			viewBox="0 0 24 24"
			width="14"
			height="14"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			{strokes(kind, active, check)}
		</svg>
	);
});
