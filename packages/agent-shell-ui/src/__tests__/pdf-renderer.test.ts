import { createApp, h, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { shellContextKey, type ShellContext } from "../context";
import { OFFICE_RENDER_TIMEOUT_MS, PDF_INPUT_LIMIT_BYTES } from "../renderers/office-preview-limits";
import PdfRenderer from "../renderers/PdfRenderer.vue";

const pdfMock = vi.hoisted(() => {
  const renders: Array<{ promise: Promise<void>; resolve: () => void; cancel: ReturnType<typeof vi.fn> }> = [];
  const textCancel = vi.fn();
  const destroy = vi.fn(() => Promise.resolve());
  const textContentOptions: Array<unknown> = [];
  const page = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 200 * scale, scale, userUnit: 1 }),
    render: () => {
      let resolve: () => void = () => undefined;
      const promise = new Promise<void>((done) => { resolve = done; });
      const task = { promise, resolve, cancel: vi.fn() };
      renders.push(task);
      return task;
    },
    streamTextContent: (options: unknown) => { textContentOptions.push(options); return "text source"; },
  };
  const document = { numPages: 1, getPage: vi.fn(async () => page) };
  return { renders, textCancel, textContentOptions, destroy, document };
});

vi.mock("../renderers/pdf-preview", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../renderers/pdf-preview")>();
  class FakeTextLayer {
    render() { return Promise.resolve(); }
    cancel() { pdfMock.textCancel(); }
  }
  return {
    ...actual,
    loadPdfjsModule: async () => ({
      GlobalWorkerOptions: { workerSrc: "" },
      getDocument: () => ({ promise: Promise.resolve(pdfMock.document), destroy: pdfMock.destroy }),
      TextLayer: FakeTextLayer,
    }),
  };
});

function artifact(size = 10, id = "pdf") {
  return {
    id, sessionId: "s1", runId: "r1", toolCallId: null, path: "outputs/report.pdf", size,
    sha256: "a".repeat(64), mediaType: "application/pdf", createdAt: "2026-11-29T00:00:00.000Z", seq: 1,
  } as RuntimeArtifact;
}

function mountPdf(presentation: "panel" | "inline" = "panel", size = 10) {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(PdfRenderer, {
    artifact: artifact(size), title: "Report", presentation, read: async () => new Blob(["pdf"]),
  }) });
  app.provide(shellContextKey, { labels: ref({ download: "Download", loading: "Loading" }) } as unknown as ShellContext);
  app.mount(root);
  return { app, root };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  pdfMock.renders.length = 0;
  pdfMock.textContentOptions.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("PdfRenderer cancellation and disposal", () => {
  it("destroys the loading task on render timeout and never returns from fallback to a blank canvas", async () => {
    vi.useFakeTimers();
    const { app, root } = mountPdf();
    try {
      await flush();
      expect(pdfMock.renders.length).toBe(1);
      expect(pdfMock.textContentOptions).toEqual([{ includeMarkedContent: true, disableNormalization: true }]);
      await vi.advanceTimersByTimeAsync(OFFICE_RENDER_TIMEOUT_MS + 1);
      expect(pdfMock.renders[0].cancel).toHaveBeenCalledTimes(1);
      expect(pdfMock.textCancel).toHaveBeenCalledTimes(1);
      expect(pdfMock.destroy).toHaveBeenCalledTimes(1);
      expect(root.querySelector(".file-artifact")).not.toBeNull();
      expect(root.querySelector(".file-download")).toBeNull();
      expect(root.querySelector("canvas")).toBeNull();

      pdfMock.renders[0].resolve();
      await flush();
      expect(root.querySelector(".file-artifact")).not.toBeNull();
      expect(root.querySelector(".pdf-controls")).toBeNull();
      expect(root.querySelector("canvas")).toBeNull();
    } finally { app.unmount(); }
  });

  it("keeps FileRenderer's own download in an inline oversize fallback", async () => {
    const { app, root } = mountPdf("inline", PDF_INPUT_LIMIT_BYTES + 1);
    try {
      await nextTick();
      expect(root.querySelector(".file-artifact")).not.toBeNull();
      expect(root.querySelector(".file-download")).not.toBeNull();
    } finally { app.unmount(); }
  });


  it("does not let a stale slow read clear the current request's watchdog", async () => {
    vi.useFakeTimers();
    let resolveFirstRead: (blob: Blob) => void = () => undefined;
    const firstRead = new Promise<Blob>((done) => { resolveFirstRead = done; });
    let readImpl: () => Promise<Blob> = async () => firstRead;
    const currentArtifact = ref(artifact(10, "first-pdf"));
    const root = document.createElement("div");
    document.body.append(root);
    const app = createApp({ render: () => h(PdfRenderer, {
      artifact: currentArtifact.value, title: "Report", presentation: "panel", read: () => readImpl(),
    }) });
    app.provide(shellContextKey, { labels: ref({ download: "Download", loading: "Loading" }) } as unknown as ShellContext);
    app.mount(root);
    try {
      await flush();
      expect(pdfMock.renders.length).toBe(0);
      readImpl = async () => new Blob(["pdf"]);
      currentArtifact.value = artifact(10, "second-pdf");
      await flush();
      expect(pdfMock.renders.length).toBe(1);

      resolveFirstRead(new Blob(["stale pdf"]));
      await flush();
      await vi.advanceTimersByTimeAsync(OFFICE_RENDER_TIMEOUT_MS + 1);
      expect(pdfMock.destroy).toHaveBeenCalledTimes(1);
      expect(root.querySelector(".file-artifact")).not.toBeNull();
    } finally { app.unmount(); }
  });

  it("applies the same render budget and disposal to a later zoom render", async () => {
    vi.useFakeTimers();
    const { app, root } = mountPdf();
    try {
      await flush();
      expect(pdfMock.renders.length).toBe(1);
      pdfMock.renders[0].resolve();
      await flush();
      expect(root.querySelector(".pdf-controls")).not.toBeNull();

      root.querySelector<HTMLButtonElement>('button[aria-label="放大"]')!.click();
      await flush();
      expect(pdfMock.renders.length).toBe(2);
      await vi.advanceTimersByTimeAsync(OFFICE_RENDER_TIMEOUT_MS + 1);
      expect(pdfMock.renders[1].cancel).toHaveBeenCalledTimes(1);
      expect(pdfMock.destroy).toHaveBeenCalledTimes(1);
      expect(root.querySelector(".file-artifact")).not.toBeNull();

      pdfMock.renders[1].resolve();
      await flush();
      expect(root.querySelector(".file-artifact")).not.toBeNull();
      expect(root.querySelector("canvas")).toBeNull();
    } finally { app.unmount(); }
  });
});
