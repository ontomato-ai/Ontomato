import { officePreviewAssetUrl } from "./office-preview-assets";

export interface PdfTextLayerInstance {
  render(): Promise<unknown>;
  cancel(): void;
}

export interface PdfViewport {
  width: number;
  height: number;
  scale: number;
  userUnit: number;
}

export interface PdfjsModule {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(options: Record<string, unknown>): {
    promise: Promise<PdfDocument>;
    destroy(): Promise<void>;
  };
  TextLayer: new (options: {
    textContentSource: unknown;
    container: HTMLElement;
    viewport: unknown;
  }) => PdfTextLayerInstance;
}

export interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
}

export interface PdfPage {
  getViewport(options: { scale: number }): PdfViewport;
  render(options: {
    canvasContext: CanvasRenderingContext2D;
    viewport: unknown;
    transform: number[];
  }): { promise: Promise<unknown>; cancel(): void };
  streamTextContent(options?: { includeMarkedContent?: boolean; disableNormalization?: boolean }): unknown;
}

export function configurePdfWorker(pdfjs: PdfjsModule) {
  pdfjs.GlobalWorkerOptions.workerSrc = officePreviewAssetUrl("pdf/pdf.worker.min.mjs");
}

export async function loadPdfjsModule(): Promise<PdfjsModule> {
  return import(/* @vite-ignore */ officePreviewAssetUrl("pdf/pdf.min.mjs")) as Promise<PdfjsModule>;
}

/** Local-only PDF.js document input. Scripting and annotation rendering stay absent by never passing or mounting them. */
export function pdfDocumentOptions(data: Uint8Array): Record<string, unknown> {
  return {
    data,
    cMapUrl: officePreviewAssetUrl("pdf/cmaps/"),
    cMapPacked: true,
    iccUrl: officePreviewAssetUrl("pdf/iccs/"),
    standardFontDataUrl: officePreviewAssetUrl("pdf/standard_fonts/"),
    wasmUrl: officePreviewAssetUrl("pdf/wasm/"),
    enableXfa: false,
  };
}

export function renderPdfPage(options: {
  pdfjs: PdfjsModule;
  page: PdfPage;
  canvas: HTMLCanvasElement;
  textContainer: HTMLElement;
  scale: number;
  pixelRatio: number;
}) {
  const { pdfjs, page, canvas, textContainer, scale, pixelRatio } = options;
  const viewport = page.getViewport({ scale });
  canvas.width = Math.ceil(viewport.width * pixelRatio);
  canvas.height = Math.ceil(viewport.height * pixelRatio);
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;
  textContainer.replaceChildren();
  textContainer.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
  textContainer.style.setProperty("--scale-round-x", "1px");
  textContainer.style.setProperty("--scale-round-y", "1px");
  const canvasContext = canvas.getContext("2d")!;
  const renderTask = page.render({
    canvasContext,
    viewport,
    transform: [pixelRatio, 0, 0, pixelRatio, 0, 0],
  });
  const textLayer = new pdfjs.TextLayer({
    textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
    container: textContainer,
    viewport,
  });
  return {
    viewport,
    renderTask,
    textLayer,
    finished: Promise.all([renderTask.promise, textLayer.render()]),
  };
}
