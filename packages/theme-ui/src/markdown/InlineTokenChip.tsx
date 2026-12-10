import type { MouseEventHandler, ReactNode } from "react";

function cn(...parts: Array<string | false | null | undefined>): string {
	return parts.filter(Boolean).join(" ");
}

export interface InlineTokenChipProps {
	readonly icon?: string;
	readonly iconUrl?: string;
	readonly iconNode?: ReactNode;
	readonly label: string;
	readonly title?: string;
	readonly tone?: "primary" | "member";
	readonly density?: "composer" | "prose";
	readonly className?: string;
	readonly asButton?: boolean;
	readonly onClick?: MouseEventHandler<HTMLButtonElement>;
}

/** Shared read/write representation for inline composer and user-message tokens. */
export function InlineTokenChip({
	icon,
	iconUrl,
	iconNode,
	label,
	title,
	tone = "primary",
	density = "composer",
	className,
	asButton = false,
	onClick,
}: InlineTokenChipProps): JSX.Element {
	const prose = density === "prose";
	const classes = cn(
		"select-none rounded-md border",
		prose
			? "conversation-inline-badge"
			: "mx-px inline-block max-w-full whitespace-pre px-1.5 align-baseline text-[12px] font-medium leading-[1.6]",
		tone === "member"
			? "border-primary/30 bg-primary/10 text-primary"
			: "border-primary/25 bg-primary/10 text-primary",
		asButton && "cursor-pointer hover:bg-primary/20",
		className,
	);
	const iconBox = prose
		? "conversation-inline-badge-icon"
		: "mr-1 inline-block h-3 w-3 align-[-0.15em]";
	const content = (
		<>
			{iconNode ? (
				<span
					className={cn(
						"inline-flex items-center justify-center overflow-hidden",
						prose ? iconBox : "mr-1 h-3 w-3 align-[-0.15em]",
					)}
				>
					{iconNode}
				</span>
			) : iconUrl ? (
				<img
					src={iconUrl}
					alt=""
					draggable={false}
					className={cn(iconBox, "rounded-sm object-contain")}
				/>
			) : icon ? (
				<span className={cn(icon, iconBox)} />
			) : null}
			{prose ? <span className="truncate whitespace-pre">{label}</span> : label}
		</>
	);

	return asButton ? (
		<button type="button" className={classes} title={title ?? label} onClick={onClick} data-inline-token="true">
			{content}
		</button>
	) : (
		<span className={classes} title={title ?? label} data-inline-token="true">
			{content}
		</span>
	);
}
