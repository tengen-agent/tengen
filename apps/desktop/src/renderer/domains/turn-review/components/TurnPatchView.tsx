import type { DiffLineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { PatchDiff, Virtualizer } from "@pierre/diffs/react";
import { Component, type ReactNode, useEffect, useMemo, useState } from "react";

function useDocumentDarkMode(): boolean {
	const [dark, setDark] = useState(() =>
		typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : true,
	);
	useEffect(() => {
		if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
		const root = document.documentElement;
		const sync = () => setDark(root.classList.contains("dark"));
		sync();
		const observer = new MutationObserver(sync);
		observer.observe(root, { attributes: true, attributeFilter: ["class"] });
		return () => observer.disconnect();
	}, []);
	return dark;
}

function PlainDiffFallback({ patch }: { readonly patch: string }): JSX.Element {
	const lines = useMemo(() => patch.split("\n"), [patch]);
	return (
		<pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-foreground">
			{lines.map((line, index) => {
				const cls = line.startsWith("+") && !line.startsWith("+++")
					? "bg-emerald-500/15 text-emerald-400"
					: line.startsWith("-") && !line.startsWith("---")
						? "bg-destructive/15 text-destructive"
						: line.startsWith("@@")
							? "text-primary"
							: "text-muted-foreground";
				return (
					<div key={`${index}:${line.slice(0, 16)}`} className={`whitespace-pre-wrap px-1 ${cls}`}>
						{line || " "}
					</div>
				);
			})}
		</pre>
	);
}

class PatchDiffBoundary extends Component<{ patch: string; children: ReactNode }, { failed: boolean }> {
	state = { failed: false };

	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}

	componentDidUpdate(prev: { patch: string }): void {
		if (prev.patch !== this.props.patch && this.state.failed) {
			this.setState({ failed: false });
		}
	}

	render(): ReactNode {
		if (this.state.failed) return <PlainDiffFallback patch={this.props.patch} />;
		return this.props.children;
	}
}

export function TurnPatchView<A = undefined>({
	patch,
	diffStyle = "unified",
	annotations,
	renderAnnotation,
	onCommentRange,
}: {
	readonly patch: string;
	readonly diffStyle?: "unified" | "split";
	readonly annotations?: DiffLineAnnotation<A>[];
	readonly renderAnnotation?: (annotation: DiffLineAnnotation<A>) => ReactNode;
	readonly onCommentRange?: (range: SelectedLineRange) => void;
}): JSX.Element {
	const dark = useDocumentDarkMode();
	const commentable = onCommentRange !== undefined;
	const options = useMemo(
		() => ({
			theme: dark ? "github-dark-default" : "github-light-default",
			diffStyle,
			overflow: "wrap" as const,
			disableFileHeader: true,
			...(commentable
				? {
						enableGutterUtility: true,
						enableLineSelection: true,
						lineHoverHighlight: "number" as const,
						onGutterUtilityClick: (range: SelectedLineRange) => onCommentRange?.(range),
					}
				: {}),
		}),
		[commentable, dark, diffStyle, onCommentRange],
	);

	return (
		<PatchDiffBoundary patch={patch}>
			<Virtualizer className="h-full min-h-0 overflow-auto">
				<PatchDiff<A>
					patch={patch}
					options={options}
					lineAnnotations={annotations}
					renderAnnotation={renderAnnotation}
				/>
			</Virtualizer>
		</PatchDiffBoundary>
	);
}
