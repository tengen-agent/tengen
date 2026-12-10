import { useState } from "react";
import "./tool-call-diff-stats.css";

export interface ToolCallDiffStatsProps {
	readonly additions: number;
	readonly deletions: number;
	readonly estimated?: boolean;
	readonly animate?: boolean;
	readonly label?: string;
	readonly className?: string;
}

function RollingNumber({ value }: { readonly value: number }) {
	const [sample, setSample] = useState({ value, previous: value });
	if (sample.value !== value) setSample({ value, previous: sample.value });
	if (sample.previous === value) return String(value);

	const current = String(value);
	const previous = String(sample.previous);
	let prefix = 0;
	if (current.length === previous.length) {
		while (current[prefix] === previous[prefix]) prefix += 1;
	}
	return (
		<>
			{current.slice(0, prefix)}
			<span className="diff-count-reel">
				<span
					className="diff-count-track"
					data-direction={value > sample.previous ? "up" : "down"}
					key={value}
					onAnimationEnd={() => setSample((current) => current.value === value ? { value, previous: value } : current)}
				>
					{current.slice(prefix)}
					<span aria-hidden="true" className="diff-count-previous">
						{previous.slice(prefix)}
					</span>
				</span>
			</span>
		</>
	);
}

export function ToolCallDiffStats({
	additions,
	deletions,
	estimated = false,
	animate = false,
	label,
	className,
}: ToolCallDiffStatsProps) {
	if (additions <= 0 && deletions <= 0) return null;
	return (
		<span
			data-slot="tool-call-diff-stats"
			role={label ? "img" : undefined}
			aria-label={label}
			title={label}
			className={`inline-flex shrink-0 items-baseline gap-1.5 whitespace-nowrap font-mono text-[11px] font-medium tabular-nums${className ? ` ${className}` : ""}`}
		>
			{estimated ? <span aria-hidden="true" className="-mr-0.5 text-muted-foreground">≈</span> : null}
			{additions > 0 ? (
				<span className="text-emerald-400">+{animate ? <RollingNumber value={additions} /> : additions}</span>
			) : null}
			{deletions > 0 ? (
				<span className="text-destructive">−{animate ? <RollingNumber value={deletions} /> : deletions}</span>
			) : null}
		</span>
	);
}
