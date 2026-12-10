import { type KeyboardEvent, type PointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	CHAT_CONTENT_DEFAULT_REM,
	getChatContentWidthBounds,
	persistChatContentWidth,
	readChatContentWidth,
} from "./chat-content-width";

interface WidthDrag {
	readonly element: HTMLElement;
	readonly pointerId: number;
	readonly startX: number;
	readonly startWidth: number;
	readonly direction: -1 | 1;
	x: number;
	frame: number | null;
}

function releaseDrag(drag: WidthDrag) {
	if (drag.frame !== null) cancelAnimationFrame(drag.frame);
	if (drag.element.hasPointerCapture?.(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
}

export function useChatContentWidth() {
	const bandRef = useRef<HTMLDivElement>(null);
	const dragRef = useRef<WidthDrag | null>(null);
	const [preferred, setPreferred] = useState(readChatContentWidth);
	const [geometry, setGeometry] = useState<{ pane: number; defaultWidth: number } | null>(null);
	const [preview, setPreview] = useState<number | null>(null);

	useLayoutEffect(() => {
		const band = bandRef.current;
		if (!band) return;
		const measure = () => {
			const pane = band.clientWidth;
			if (pane === 0) return;
			const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
			const defaultWidth = Math.round(CHAT_CONTENT_DEFAULT_REM * rem);
			setGeometry((old) => (old?.pane === pane && old.defaultWidth === defaultWidth ? old : { pane, defaultWidth }));
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(band);
		return () => observer.disconnect();
	}, []);

	const { min, max } = getChatContentWidthBounds(geometry?.pane ?? 0);
	const clamp = (value: number) => Math.round(Math.max(min, Math.min(max, value)));
	const width = geometry ? clamp(preview ?? preferred ?? geometry.defaultWidth) : null;

	function commit(next: number | null) {
		setPreferred(next);
		persistChatContentWidth(next);
	}

	function finish(drag: WidthDrag, accepted: boolean) {
		dragRef.current = null;
		releaseDrag(drag);
		setPreview(null);
		if (!accepted || max <= min) return;
		const next = clamp(drag.startWidth + drag.direction * 2 * (drag.x - drag.startX));
		// Clicking, or moving farther into a bound, must not replace a wider preference.
		if (next !== clamp(drag.startWidth)) commit(next);
	}

	useEffect(() => {
		const cancel = () => {
			const drag = dragRef.current;
			if (!drag) return;
			dragRef.current = null;
			releaseDrag(drag);
		};
		const onBlur = () => {
			cancel();
			setPreview(null);
		};
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("blur", onBlur);
			cancel();
		};
	}, []);

	function handle(direction: -1 | 1) {
		return {
			onPointerDown(event: PointerEvent<HTMLDivElement>) {
				if (event.button !== 0 || width === null || max <= min || dragRef.current) return;
				event.preventDefault();
				const element = event.currentTarget;
				element.focus({ preventScroll: true });
				element.setPointerCapture?.(event.pointerId);
				dragRef.current = {
					element,
					pointerId: event.pointerId,
					startX: event.clientX,
					startWidth: width,
					direction,
					x: event.clientX,
					frame: null,
				};
				setPreview(width);
			},
			onPointerMove(event: PointerEvent<HTMLDivElement>) {
				const drag = dragRef.current;
				if (!drag || drag.pointerId !== event.pointerId) return;
				drag.x = event.clientX;
				if (drag.frame !== null) return;
				drag.frame = requestAnimationFrame(() => {
					drag.frame = null;
					setPreview(drag.startWidth + drag.direction * 2 * (drag.x - drag.startX));
				});
			},
			onPointerUp(event: PointerEvent<HTMLDivElement>) {
				const drag = dragRef.current;
				if (drag?.pointerId !== event.pointerId) return;
				drag.x = event.clientX;
				finish(drag, true);
			},
			onPointerCancel: cancelPointer,
			onLostPointerCapture: cancelPointer,
			onDoubleClick() {
				if (!dragRef.current) commit(null);
			},
			onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
				const drag = dragRef.current;
				if (drag) {
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						finish(drag, false);
					}
					return;
				}
				if (width === null) return;
				const step = event.shiftKey ? 48 : 16;
				let next: number | null;
				switch (event.key) {
					case "ArrowLeft":
						next = clamp(width - direction * step);
						break;
					case "ArrowRight":
						next = clamp(width + direction * step);
						break;
					case "Home":
						next = null;
						break;
					case "End":
						next = max;
						break;
					default:
						return;
				}
				event.preventDefault();
				event.stopPropagation();
				if (next === null || next !== width) commit(next);
			},
		};
	}

	function cancelPointer(event: PointerEvent<HTMLDivElement>) {
		const drag = dragRef.current;
		if (drag?.pointerId === event.pointerId) finish(drag, false);
	}

	return { bandRef, handle, min, max, width, resizing: preview !== null };
}
