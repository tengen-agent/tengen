import {
	type MouseEvent as ReactMouseEvent,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useEffect,
	useRef,
	type WheelEvent,
} from "react";
import type { PetActionId } from "../../../../shared/pet-actions";

const PET_DRAG_THRESHOLD_PX = 5;

function isPointOverElement(element: HTMLElement | null, clientX: number, clientY: number): boolean {
	const bounds = element?.getBoundingClientRect();
	return Boolean(
		bounds && clientX >= bounds.left && clientX <= bounds.right && clientY >= bounds.top && clientY <= bounds.bottom,
	);
}

export function usePetWindowInteractions({
	actionId,
	videoRef,
}: {
	actionId: PetActionId | undefined;
	videoRef: RefObject<HTMLDivElement | null>;
}) {
	const activePress = useRef<{ cancel: () => void; allowClick: boolean } | null>(null);
	const lastMoveEnd = useRef<Promise<void> | null>(null);
	const clickReady = useRef(false);
	const firstClickValid = useRef(false);
	const isPointOverVideo = (clientX: number, clientY: number) =>
		isPointOverElement(videoRef.current, clientX, clientY);

	useEffect(() => () => activePress.current?.cancel(), []);

	const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
		event.preventDefault();
		event.stopPropagation();
		if (activePress.current) activePress.current.allowClick = false;
		clickReady.current = false;
		firstClickValid.current = false;
		if (actionId) {
			void window.tengenPet?.resizeVideoByWheel(actionId, event.deltaY);
		}
	};

	const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
		if (!clickReady.current || event.button !== 0) return;
		clickReady.current = false;
		// 使用 Chromium 的系统连击计数，但拖动产生的 click 不能作为双击的第一下。
		const isDouble = event.detail === 2 && firstClickValid.current;
		firstClickValid.current = event.detail === 1;
		if (!firstClickValid.current && !isDouble) return;
		void window.tengenPet?.reportClick(isDouble ? "double-click" : "single-click").catch((error) => {
			console.error("Failed to report desktop pet click", error);
		});
	};

	const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		clickReady.current = false;
		if (event.button !== 0 || !isPointOverVideo(event.clientX, event.clientY)) {
			firstClickValid.current = false;
			return;
		}
		if (activePress.current) return;
		event.preventDefault();
		const { currentTarget: target, pointerId, screenX, screenY } = event;
		target.setPointerCapture(pointerId);
		const bridge = window.tengenPet;
		void bridge?.setMousePassthrough(false);
		// 按下即记录原点，越过阈值才移动，避免丢失拖动的第一段位移。
		// 主进程只有一份移动会话，快速连击时不能让上一次 end 清掉下一次 begin。
		const begin = () => bridge?.beginWindowMove() ?? Promise.resolve();
		const ready = lastMoveEnd.current ? lastMoveEnd.current.then(begin) : begin();
		let dragged = false;
		const crossedThreshold = (point: PointerEvent) =>
			Math.hypot(point.screenX - screenX, point.screenY - screenY) >= PET_DRAG_THRESHOLD_PX;

		const move = (point: PointerEvent) => {
			if (point.pointerId !== pointerId) return;
			point.preventDefault();
			if (!dragged && !crossedThreshold(point)) return;
			dragged = true;
			void ready
				.then(() => bridge?.moveWindow())
				.catch((error) => {
					console.error("Failed to move desktop pet", error);
				});
		};
		const finish = (validClick: boolean) => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", release);
			window.removeEventListener("pointercancel", cancel);
			target.removeEventListener("lostpointercapture", cancel);
			clickReady.current = validClick && activePress.current?.allowClick === true;
			activePress.current = null;
			if (!clickReady.current) firstClickValid.current = false;
			lastMoveEnd.current = ready
				.then(() => bridge?.endWindowMove())
				.catch((error) => {
					console.error("Failed to finish desktop pet move", error);
				});
		};
		const release = (point: PointerEvent) => {
			if (point.pointerId !== pointerId) return;
			finish(
				point.button === 0 &&
					!dragged &&
					!crossedThreshold(point) &&
					isPointOverVideo(point.clientX, point.clientY),
			);
		};
		const cancel = (point?: PointerEvent) => {
			if (point && point.pointerId !== pointerId) return;
			// 左键仍按住时保留原有的 window 拖动监听，但不再将松手认作点击。
			if (point?.type === "lostpointercapture" && (point.buttons & 1) !== 0 && activePress.current) {
				activePress.current.allowClick = false;
				return;
			}
			finish(false);
		};
		activePress.current = { cancel, allowClick: true };
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", release);
		window.addEventListener("pointercancel", cancel);
		target.addEventListener("lostpointercapture", cancel);
	};

	return {
		handleClick,
		handlePointerDown,
		handlePointerLeave: () => {
			if (!activePress.current) void window.tengenPet?.setMousePassthrough(true);
		},
		handlePointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
			void window.tengenPet?.setMousePassthrough(
				!activePress.current && !isPointOverVideo(event.clientX, event.clientY),
			);
		},
		handleWheel,
	};
}
