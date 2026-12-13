import type { JSX } from "react";


/** Small pill that marks a feature as experimental; pass localized text. */
export function ExperimentalBadge({ label }: { readonly label: string }): JSX.Element {
	return (
		<span
			className="shrink-0 rounded-full bg-primary/10 px-2 py-px text-[10px] font-medium leading-4 text-primary"
		>
			{label}
		</span>
	);
}
