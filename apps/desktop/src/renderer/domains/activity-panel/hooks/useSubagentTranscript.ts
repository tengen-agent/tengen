import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import type { ChatConversationItem } from "@shared/store/atoms";
import { useEffect, useState } from "react";
import { fullHistoryToChat } from "../../conversation/services/chat-service";

interface Transcript {
	file: string;
	attempt: number;
	messages: ChatConversationItem[];
	failed: boolean;
}

// 新子会话可能先公布路径再创建文件。仅为这个短窗口重试，不轮询历史。
const FILE_RETRIES = [200, 500, 1000, 2000];

export function useSubagentTranscript(file: string | undefined) {
	const [result, setResult] = useState<Transcript>();
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		setResult(undefined);
		if (!file) return;
		const controller = new AbortController();
		const { signal } = controller;
		let timer: number | undefined;
		let unsubscribe: (() => void) | undefined;
		async function load(path: string, retry: number) {
			let receivedUpdate = false;
			try {
				// 先监听再读初始记录，初始化期间推送的新快照优先。
				const dispose = await window.tengen.session.subscribeViewer(path, (snapshot) => {
					if (signal.aborted) return;
					receivedUpdate = true;
					setResult({ file: path, attempt, messages: fullHistoryToChat(snapshot.history), failed: false });
				});
				if (signal.aborted) return dispose();
				unsubscribe = dispose;
				const initial = await window.tengen.session.openViewer(path);
				if (signal.aborted || receivedUpdate) return;
				setResult({ file: path, attempt, messages: fullHistoryToChat(initial.history), failed: false });
			} catch (error) {
				if (signal.aborted || receivedUpdate) return;
				unsubscribe?.();
				unsubscribe = undefined;
				if (retry < FILE_RETRIES.length && /ENOENT|not found|no such file/i.test(String(error))) {
					timer = window.setTimeout(() => void load(path, retry + 1), FILE_RETRIES[retry]);
					return;
				}
				setResult({ file: path, attempt, messages: [], failed: true });
			}
		}
		void waitForCommittedPaint({ signal }).then(() => {
			if (!signal.aborted) void load(file, 0);
		});
		return () => {
			controller.abort();
			window.clearTimeout(timer);
			unsubscribe?.();
		};
	}, [file, attempt]);

	const current = result?.attempt === attempt && result.file === file ? result : undefined;
	return {
		messages: current?.messages ?? [],
		loading: Boolean(file && !current),
		failed: current?.failed ?? false,
		retry: () => setAttempt((value) => value + 1),
	};
}
