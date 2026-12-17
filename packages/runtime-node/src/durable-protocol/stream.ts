import type { DurableEvent, DurableParams, DurableReply, Frame } from "./contract.js";

type StreamFrame = Extract<Frame, { type: "event" | "ack" | "gap" }>;
type StreamMessage =
	| Omit<Extract<Frame, { type: "event" }>, "family" | "epoch" | "version">
	| { type: "ack"; streamId: string; sequence: number }
	| { type: "gap"; streamId: string };

type Subscription = {
	name: string;
	// 每次订阅使用新的交换身份，即使用户选择了同名订阅，旧回执也无权推进。
	token: string;
	window: number;
	sequence: number;
	acked: number;
	position: number;
	processing: Promise<void>;
	controller: AbortController;
};

export interface StreamConsumer {
	onEvent?(
		event: DurableEvent,
		context: { streamId: string; sequence: number; signal: AbortSignal },
	): void | Promise<void>;
	onGap?(streamId: string): void;
}

/** 每条连接最多一个观察者；只保存传输水位，不维护历史或第二份待投递日志。 */
export class DurableStream {
	private active?: Subscription;
	private preparing?: {
		name: string;
		token: string;
		controller: AbortController;
		window: number;
		early: StreamFrame[];
		gap: boolean;
	};
	private timer?: NodeJS.Timeout;
	private second = 0;
	private sent = 0;
	private head = 0;
	private needsSnapshot = false;

	constructor(
		private readonly consumer: StreamConsumer,
		private readonly send: (message: StreamMessage) => void,
	) {}

	tokenFor(name: string) {
		if (this.preparing?.name === name) return this.preparing.token;
		if (this.active?.name === name) return this.active.token;
	}

	checkObserve(params: DurableParams<"observe">) {
		if (this.needsSnapshot && params.after !== undefined) return "snapshot_required";
		// 位置不能区分同一落盘位置的 committed 与 terminal；不等回调自身的 ACK，拒绝本次替换即可。
		if (this.active && this.active.sequence !== this.active.acked) return "busy";
	}

	prepare(token: string, { streamId, window }: DurableParams<"observe">) {
		this.preparing?.controller.abort();
		this.preparing = { name: streamId, token, controller: new AbortController(), window, early: [], gap: false };
		return this.preparing.controller.signal;
	}

	attach(token: string, params: DurableParams<"observe">, result: DurableReply<"observe">) {
		if (this.preparing?.token !== token) return "revoked";
		const { early, gap } = this.preparing;
		if (gap) {
			this.stop();
			this.needsSnapshot = true;
			this.consumer.onGap?.(params.streamId);
			return "snapshot_required";
		}
		const code = this.checkObserve(params);
		if (code) return code;
		if ((this.needsSnapshot && result.mode !== "snapshot") || result.position < this.head) return "snapshot_required";
		this.preparing = undefined;
		this.stop();
		this.needsSnapshot = false;
		this.head = result.position;
		this.active = {
			name: params.streamId,
			token,
			window: params.window,
			sequence: 0,
			acked: 0,
			position: result.position,
			// 注册水位必须同步；暂存帧的业务回调留到下一轮，避免抢在调用方 await observe 取得快照前。
			processing: early.length ? new Promise<void>((resolve) => setImmediate(resolve)) : Promise.resolve(),
			controller: new AbortController(),
		};
		for (const frame of early) this.receive(frame, true);
		if (this.needsSnapshot) return "snapshot_required";
	}

	finishPreparation(token: string) {
		if (this.preparing?.token === token) this.preparing = undefined;
	}

	stop(name?: string) {
		if (name === undefined || name === this.preparing?.name) {
			this.preparing?.controller.abort();
			this.preparing = undefined;
		}
		if (name !== undefined && name !== this.active?.name) return;
		clearTimeout(this.timer);
		this.active?.controller.abort();
		this.active = undefined;
	}

	private gap(s: Subscription, notify: boolean) {
		if (this.active !== s) return;
		this.stop();
		this.needsSnapshot = true;
		if (notify) this.send({ type: "gap", streamId: s.token });
		this.consumer.onGap?.(s.name);
	}

	private watch(s: Subscription) {
		clearTimeout(this.timer);
		if (s.acked === s.sequence) return;
		this.timer = setTimeout(() => this.gap(s, true), 15_000);
		this.timer.unref();
	}

	publish(event: DurableEvent): boolean {
		const s = this.active;
		if (event.kind !== "progress") this.head = Math.max(this.head, event.position);
		if (!s) return false;
		const second = Math.floor(Date.now() / 1000);
		if (second !== this.second) {
			this.sent = 0;
			this.second = second;
		}
		if (s.sequence - s.acked >= s.window || this.sent >= 64 || event.position < s.position) {
			// 进度可跳过；丢失任何提交或终态都要求重新获取一致快照。
			if (event.kind !== "progress") this.gap(s, true);
			return false;
		}
		this.sent++;
		if (event.kind !== "progress") s.position = event.position;
		this.send({ type: "event", streamId: s.token, sequence: ++s.sequence, event });
		if (s !== this.active) return false;
		if (s.sequence === s.acked + 1) this.watch(s);
		return true;
	}

	receive(frame: StreamFrame, subscriber: boolean) {
		// 发布端已绑定新流，响应却可能晚于事件。只暂存新交换的一个窗口，缺口优先于旧快照。
		const pending = this.preparing;
		if (subscriber && pending?.token === frame.streamId) {
			if (pending.gap) return;
			if (frame.type !== "event" || pending.early.length >= pending.window) {
				pending.gap = true;
				pending.early.length = 0;
				if (frame.type !== "gap") this.send({ type: "gap", streamId: frame.streamId });
			} else pending.early.push(frame);
			return;
		}
		const s = this.active;
		if (!s || s.token !== frame.streamId) return;
		if (frame.type === "gap") return this.gap(s, false);
		if (frame.type === "ack") {
			if (subscriber || frame.sequence > s.sequence) return this.gap(s, true);
			if (frame.sequence <= s.acked) return;
			s.acked = frame.sequence;
			this.watch(s);
			return;
		}
		if (!subscriber || frame.sequence > s.sequence + 1 || frame.sequence > s.acked + s.window)
			return this.gap(s, true);
		if (frame.sequence <= s.sequence) {
			if (s.acked) this.send({ type: "ack", streamId: s.token, sequence: s.acked });
			return;
		}
		if (frame.event.position < s.position) return this.gap(s, true);
		if (frame.event.kind !== "progress") s.position = this.head = frame.event.position;
		s.sequence = frame.sequence;
		s.processing = s.processing
			.then(async () => {
				if (this.active !== s) return;
				await this.consumer.onEvent?.(frame.event, {
					streamId: s.name,
					sequence: frame.sequence,
					signal: s.controller.signal,
				});
				if (this.active !== s) return;
				s.acked = frame.sequence;
				this.send({ type: "ack", streamId: s.token, sequence: s.acked });
			})
			.catch(() => this.gap(s, true));
	}
}
