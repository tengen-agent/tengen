/**
 * 「进行中」指示器的共享步进动画：呼吸文字、状态点、波纹、转弧。
 *
 * macOS 主窗口带毛玻璃，页面每出一帧系统都要整窗重合成；流式期间这些指示器若各自用平滑关键帧，
 * 每个都是 60fps，任意一个都能把 GPU 顶到几成。实测（Chromium 132）几种写法：
 * - opacity/transform 关键帧 + steps(16)：每秒画 12 帧，主线程≈0（合成器直接驱动）。
 * - 注册自定义属性做时钟：画帧同样 12/s，但 Blink 每帧都在主线程重算样式，挂在 :root 上时 300ms/s。
 * - 平滑曲线：70 帧/s。
 * 所以用 Web Animations API 给每个元素建 steps(16) 的 opacity/transform 动画，再把 startTime 锁到
 * 文档时间线原点：所有指示器同拍，整页每秒最多因此多出 10 帧，主线程零开销。
 *
 * 元素只需带登记表里的类名（theme-ui 组件保持纯声明），由本模块用 MutationObserver 挂上动画、
 * 卸载时取消。后台暂停（窗口看不见，或用户开启了失去焦点时暂停）沿用 inactive-window-animations：
 * 脚本动画它会直接 pause()/play()。
 */

const PERIOD_MS = 1600;
const STEPS = 16;

interface LiveAnimationSpec {
	readonly keyframes: Keyframe[];
	/** 相位偏移（周期的比例），第二圈波纹错开半周用。 */
	readonly offset?: number;
}

// 错峰只用完整步长，多个图标或同一图标的不同笔画都在相同的 100ms 边界换帧。
function stagger(
	name: string,
	count: number,
	delaySteps: number,
	keyframes: Keyframe[],
): [string, LiveAnimationSpec][] {
	return Array.from({ length: count }, (_, index) => [
		`.execution-${name}-${index + 1}`,
		{ keyframes, offset: ((STEPS - index * delaySteps) % STEPS) / STEPS },
	]);
}

/** 类名 → 动画。减少动态偏好时不挂载动画，保留静态笔画。 */
const REGISTRY: ReadonlyArray<readonly [selector: string, spec: LiveAnimationSpec]> = [
	// 折叠头「处理中」文字：1 ↔ 0.58 呼吸。
	[".processing-shimmer", { keyframes: [{ opacity: 1 }, { opacity: 0.58 }, { opacity: 1 }] }],
	// 运行中的工具名：1 ↔ 0.55 呼吸。
	[".tool-call-shimmer-text", { keyframes: [{ opacity: 1 }, { opacity: 0.55 }, { opacity: 1 }] }],
	// 运行中的小圆点：1 ↔ 0.4 呼吸。
	[".tengen-live-dot", { keyframes: [{ opacity: 1 }, { opacity: 0.4 }, { opacity: 1 }] }],
	// 思考进行中的灯泡图标：1 ↔ 0.4 轻微呼吸。
	[".thinking-icon-breathe", { keyframes: [{ opacity: 1 }, { opacity: 0.4 }, { opacity: 1 }] }],
	// 进行中待办标签：1 ↔ 0.6 呼吸。
	[".todo-label-sheen", { keyframes: [{ opacity: 1 }, { opacity: 0.6 }, { opacity: 1 }] }],
	// 进行中待办的转弧：16 步一圈。
	[".todo-marker-spin", { keyframes: [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }] }],
	// Solar 的轮廓保留原位，只让气泡点、文字、目录节点、星光依次变化。
	...stagger("dot", 3, 3, [
		{ transform: "translateY(0)", opacity: 0.45 },
		{ transform: "translateY(-2px)", opacity: 1, offset: 0.1875 },
		{ transform: "translateY(0)", opacity: 0.45, offset: 0.375 },
		{ transform: "translateY(0)", opacity: 0.45 },
	]),
	...stagger("line", 3, 4, [
		{ opacity: 0.45, transform: "scaleX(.72)" },
		{ opacity: 1, transform: "scaleX(1)", offset: 0.25 },
		{ opacity: 0.45, transform: "scaleX(.72)", offset: 0.625 },
		{ opacity: 0.45, transform: "scaleX(.72)" },
	]),
	...stagger("node", 2, 8, [
		{ opacity: 1, transform: "translateX(0)" },
		{ opacity: 0.4, transform: "translateX(-1.5px)" },
		{ opacity: 1, transform: "translateX(0)" },
	]),
	...stagger("star", 3, 5, [{ opacity: 1 }, { opacity: 0.15 }, { opacity: 1 }]),
	[".execution-pulse", { keyframes: [{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }] }],
	[".execution-bolt", { keyframes: [{ opacity: 1 }, { opacity: 0.2 }, { opacity: 1, offset: 0.875 }] }],
	[
		".execution-left",
		{ keyframes: [{ transform: "none" }, { transform: "translateX(-1.5px)" }, { transform: "none" }] },
	],
	[
		".execution-right",
		{ keyframes: [{ transform: "none" }, { transform: "translateX(1.5px)" }, { transform: "none" }] },
	],
	[
		".execution-cursor",
		{
			keyframes: [
				{ opacity: 1 },
				{ opacity: 1, offset: 0.4375 },
				{ opacity: 0.15, offset: 0.5 },
				{ opacity: 0.15, offset: 0.9375 },
				{ opacity: 1 },
			],
		},
	],
	[
		".execution-pencil",
		{
			keyframes: [
				{ transform: "none" },
				{ transform: "translate(-.8px, 1px) rotate(4deg)" },
				{ transform: "translate(.3px, -1px) rotate(-3deg)" },
				{ transform: "translate(1px, .6px) rotate(-2deg)" },
				{ transform: "none" },
			],
		},
	],
	[
		".execution-scan",
		{
			keyframes: [
				{ transform: "none" },
				{ transform: "translate(-1.2px, -.7px)" },
				{ transform: "translate(.8px, -1.2px)" },
				{ transform: "translate(1px, .8px)" },
				{ transform: "none" },
			],
		},
	],
	// 活动状态点：光晕在前 70% 相位扩散淡出、后 30% 停住；核心点同拍。
	[
		".activity-dot-halo",
		{
			keyframes: [
				{ transform: "scale(0.7)", opacity: 0.55, offset: 0 },
				{ transform: "scale(2.1)", opacity: 0, offset: 0.7 },
				{ transform: "scale(2.1)", opacity: 0, offset: 1 },
			],
		},
	],
	[".activity-dot-core", { keyframes: [{ opacity: 1 }, { opacity: 0.55 }, { opacity: 1 }] }],
	// 发送按钮的两圈波纹：由内向外扩散淡出，第二圈错开半周。
	[
		".send-button-ripple-1",
		{
			keyframes: [
				{ transform: "scale(1)", opacity: 0.55 },
				{ transform: "scale(1.35)", opacity: 0 },
			],
		},
	],
	[
		".send-button-ripple-2",
		{
			keyframes: [
				{ transform: "scale(1)", opacity: 0.55 },
				{ transform: "scale(1.35)", opacity: 0 },
			],
			offset: 0.5,
		},
	],
];

const ANY_SELECTOR = REGISTRY.map(([selector]) => selector).join(", ");

export const LIVE_ANIMATION_SELECTORS: readonly string[] = REGISTRY.map(([selector]) => selector);

// 注册表只含单个类选择器；避免每次 class 变化都逐项匹配整张表。
const specsByClass = new Map(REGISTRY.map(([selector, spec]) => [selector.slice(1), spec]));

function specFor(element: Element): LiveAnimationSpec | undefined {
	for (const name of element.classList) {
		const spec = specsByClass.get(name);
		if (spec) return spec;
	}
	return undefined;
}

/** 安装后立即给页面上已有的指示器挂动画；返回卸载函数（取消本模块创建的动画）。 */
export function installLiveAnimations(root: ParentNode = document): () => void {
	const animations = new Map<Element, { spec: LiveAnimationSpec; animation: Animation }>();
	const motion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : undefined;

	const detach = (element: Element): void => {
		animations.get(element)?.animation.cancel();
		animations.delete(element);
	};

	const attach = (element: Element): void => {
		if (typeof element.animate !== "function") return;
		const spec = specFor(element);
		// React 可复用同一条 SVG path 切换活动；换动作时才取消，改颜色等不重启。
		if (animations.get(element)?.spec === spec) return;
		detach(element);
		if (!spec) return;
		const animation = element.animate(spec.keyframes, {
			duration: PERIOD_MS,
			easing: `steps(${STEPS}, end)`,
			iterations: Number.POSITIVE_INFINITY,
		});
		// 锁到文档时间线原点：不管元素何时挂载，所有指示器都在同一步上换帧。
		animation.startTime = 0 - (spec.offset ?? 0) * PERIOD_MS;
		animations.set(element, { spec, animation });
	};

	const scan = (node: Node): void => {
		if (!(node instanceof Element)) return;
		attach(node);
		for (const element of node.querySelectorAll(ANY_SELECTOR)) attach(element);
	};

	const sweep = (node: Node): void => {
		if (!(node instanceof Element)) return;
		detach(node);
		for (const element of node.querySelectorAll(ANY_SELECTOR)) detach(element);
	};

	const observer = new MutationObserver((records) => {
		for (const record of records) {
			if (record.type === "attributes") {
				const element = record.target;
				if (!(element instanceof Element)) continue;
				if (root.contains(element)) attach(element);
				else detach(element);
				continue;
			}
			for (const node of record.removedNodes) sweep(node);
			for (const node of record.addedNodes) scan(node);
		}
	});
	const stop = (): void => {
		observer.disconnect();
		for (const element of animations.keys()) detach(element);
	};
	const update = (): void => {
		if (motion?.matches) {
			stop();
			return;
		}
		scan(root instanceof Element ? root : document.documentElement);
		observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
	};
	update();
	motion?.addEventListener?.("change", update);
	return () => {
		motion?.removeEventListener?.("change", update);
		stop();
	};
}
