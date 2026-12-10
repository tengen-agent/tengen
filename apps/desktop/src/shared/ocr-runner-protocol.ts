export const OCR_ENGINE_MISSING_CODE = "OCR_ENGINE_MISSING";

export const OCR_RUNNER_CHANNELS = {
	READY: "tengen:ocr:ready",
	START: "tengen:ocr:start",
	PROGRESS: "tengen:ocr:progress",
	DONE: "tengen:ocr:done",
	ERROR: "tengen:ocr:error",
} as const;

export interface OcrProgressEvent {
	page: number;
	total: number;
	phase: "text-layer" | "render" | "ocr" | "done";
}

export interface OcrPageResult {
	page: number;
	text: string;
	width: number;
	height: number;
	source: "text-layer" | "ocr" | "image";
	ocrDurationMs?: number;
	confidence?: number;
	imagePng?: ArrayBuffer;
}

export interface OcrPdfStartPayload {
	sessionId: string;
	kind: "pdf";
	pdfBytes: ArrayBuffer;
	pages: string;
	dpi: number;
	preferTextLayer: boolean;
	textLayerMinChars: number;
	renderScanned: boolean;
	engineBaseUrl: string | null;
}

export interface OcrImageStartPayload {
	sessionId: string;
	kind: "image";
	images: Array<{ bytes: ArrayBuffer; mime: string }>;
	engineBaseUrl: string;
}

export type OcrStartPayload = OcrPdfStartPayload | OcrImageStartPayload;

export interface OcrFinalResult {
	totalPages: number;
	engine: string;
	pages: OcrPageResult[];
}

export interface OcrBridge {
	notifyReady(sessionId: string): void;
	onStart(handler: (payload: OcrStartPayload) => void): void;
	reportProgress(sessionId: string, event: OcrProgressEvent): void;
	reportDone(sessionId: string, result: OcrFinalResult): void;
	reportError(sessionId: string, code: string, message: string): void;
}
