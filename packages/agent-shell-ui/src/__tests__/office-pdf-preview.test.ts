import { createApp, h, nextTick, ref } from "vue";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveArtifactRenderer } from "../artifacts";
import { shellContextKey, type ShellContext } from "../context";
import OfficeArtifactRenderer from "../renderers/OfficeArtifactRenderer.vue";
import { defaultArtifactRenderers } from "../renderers";
import { officePreviewCsp, buildOfficePreviewSrcdoc, randomOfficePreviewNonce, OFFICE_IFRAME_SANDBOX } from "../renderers/office-preview-document";
import {
  DOCX_INPUT_LIMIT_BYTES,
  OFFICE_RENDER_TIMEOUT_MS,
  OFFICE_ZIP_LIMITS,
  PDF_INPUT_LIMIT_BYTES,
  PPTX_INPUT_LIMIT_BYTES,
} from "../renderers/office-preview-limits";
import { resolveOfficePreviewAssetRoot } from "../renderers/office-preview-assets";
import { pdfDocumentOptions, renderPdfPage, type PdfjsModule } from "../renderers/pdf-preview";
import { ARTIFACT_PREVIEW_NOTE, ARTIFACT_PREVIEW_TOO_LARGE } from "../renderers/preview-note";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

function artifact(path: string, size: number) {
  return {
    id: path, sessionId: "s1", runId: "r1", toolCallId: null, path, size,
    sha256: "a".repeat(64), mediaType: "application/octet-stream", createdAt: "2026-11-29T00:00:00.000Z", seq: 1,
  } as never;
}

function mountOffice(size: number, read: () => Promise<Blob>, presentation: "panel" | "inline" = "panel") {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(OfficeArtifactRenderer, {
    artifact: artifact("outputs/report.docx", size), title: "Report", presentation, format: "docx", read,
  }) });
  app.provide(shellContextKey, { labels: ref({ download: "Download", loading: "Loading" }) } as unknown as ShellContext);
  app.mount(root);
  return { app, root };
}

describe("office and PDF preview registration and budgets", () => {
  it("registers OOXML presentations, documents and PDFs without claiming legacy Office or Excel files", () => {
    for (const path of ["outputs/deck.pptx", "outputs/report.docx", "outputs/file.pdf"]) {
      expect(resolveArtifactRenderer(path, [], defaultArtifactRenderers).component).not.toBeNull();
    }
    for (const path of ["outputs/deck.ppt", "outputs/report.doc", "outputs/book.xlsx", "outputs/book.xls"]) {
      expect(resolveArtifactRenderer(path, [], defaultArtifactRenderers).component).toBeNull();
    }
  });

  it("keeps input, ZIP and timeout budgets in the shared constants module", () => {
    expect(PPTX_INPUT_LIMIT_BYTES).toBe(10_485_760);
    expect(DOCX_INPUT_LIMIT_BYTES).toBe(8_388_608);
    expect(PDF_INPUT_LIMIT_BYTES).toBe(8_388_608);
    expect(OFFICE_ZIP_LIMITS).toEqual({ maxUncompressedSize: 16_777_216, maxEntries: 2_000 });
    expect(OFFICE_RENDER_TIMEOUT_MS).toBe(10_000);
  });
});

describe("office isolation document", () => {
  it("puts a random nonce-bound CSP before the trusted scripts and allows scripts only", () => {
    const first = randomOfficePreviewNonce();
    const second = randomOfficePreviewNonce();
    expect(first).not.toBe(second);
    const csp = officePreviewCsp(first);
    expect(csp).toContain(`script-src 'nonce-${first}'`);
    expect(csp).not.toMatch(/https?:|cdn|allow-same-origin/);
    expect(OFFICE_IFRAME_SANDBOX).toBe("allow-scripts");
    const srcdoc = buildOfficePreviewSrcdoc("pptx", first, ["parent.postMessage({kind:'ready'},'*')"]);
    expect(srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(srcdoc.indexOf("<script"));
    expect(srcdoc).toContain(`<script nonce="${first}">`);
    expect(srcdoc).toContain(".slide-prgrph { font-weight: 400; }");
  });
});

describe("office fallback behavior", () => {
  it("uses the neutral large-file message and the panel form of the file fallback without a renderer download", async () => {
    const { app, root } = mountOffice(DOCX_INPUT_LIMIT_BYTES + 1, async () => new Blob(["never read"]));
    try {
      await nextTick();
      expect(root.textContent).toContain("文件较大，暂不预览");
      expect(root.querySelector(".file-artifact")).not.toBeNull();
      expect(root.querySelector(".file-download")).toBeNull();
    } finally { app.unmount(); }
  });

  it("keeps FileRenderer's own download in an inline fallback", async () => {
    const { app, root } = mountOffice(DOCX_INPUT_LIMIT_BYTES + 1, async () => new Blob(["never read"]), "inline");
    try {
      await nextTick();
      expect(root.textContent).toContain("文件较大，暂不预览");
      expect(root.querySelector(".file-artifact")).not.toBeNull();
      expect(root.querySelector(".file-download")).not.toBeNull();
    } finally { app.unmount(); }
  });

  it("falls back without throwing when the artifact cannot be read", async () => {
    const { app, root } = mountOffice(10, async () => { throw new Error("unreadable"); });
    try {
      await vi.waitFor(() => expect(root.querySelector(".file-artifact")).not.toBeNull());
      expect(root.querySelector(".file-download")).toBeNull();
    } finally { app.unmount(); }
  });

  it("accepts frame messages only for the live nonce and source", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("/* trusted */", { status: 200 })));
    const root = document.createElement("div");
    document.body.append(root);
    const makeArtifact = (id: string) => ({
      id, sessionId: "s1", runId: "r1", toolCallId: null, path: "outputs/report.docx", size: 10,
      sha256: "a".repeat(64), mediaType: "application/octet-stream", createdAt: "2026-11-29T00:00:00.000Z", seq: 1,
    }) as RuntimeArtifact;
    const currentArtifact = ref(makeArtifact("first"));
    const app = createApp({ render: () => h(OfficeArtifactRenderer, {
      artifact: currentArtifact.value, title: "Report", presentation: "panel", format: "docx", read: async () => new Blob(["zip"]),
    }) });
    app.provide(shellContextKey, { labels: ref({ download: "Download", loading: "Loading" }) } as unknown as ShellContext);
    app.mount(root);
    try {
      const flush = async () => { for (let i = 0; i < 4; i += 1) await vi.advanceTimersByTimeAsync(0); };
      const nonceOf = (frame: HTMLIFrameElement) => /script-src 'nonce-([^']+)'/.exec(frame.getAttribute("srcdoc") ?? "")?.[1] ?? "";
      const post = (frame: HTMLIFrameElement, nonce: string, kind: string) => {
        window.dispatchEvent(new MessageEvent("message", {
          data: { kind, nonce }, origin: "null", source: frame.contentWindow,
        }));
      };
      await flush();
      const first = root.querySelector("iframe")!;
      const firstNonce = nonceOf(first);
      expect(firstNonce).not.toBe("");
      post(first, firstNonce, "rendered");
      await nextTick();
      expect(root.querySelector(".office-stage")!.getAttribute("aria-busy")).toBe("false");

      currentArtifact.value = makeArtifact("second");
      await flush();
      const second = root.querySelector("iframe")!;
      const secondNonce = nonceOf(second);
      expect(secondNonce).not.toBe(firstNonce);
      post(second, firstNonce, "error");
      await nextTick();
      expect(root.querySelector(".file-artifact")).toBeNull();
      window.dispatchEvent(new MessageEvent("message", {
        data: { kind: "error", nonce: secondNonce }, origin: "null", source: null,
      }));
      await nextTick();
      expect(root.querySelector(".file-artifact")).toBeNull();
      post(second, secondNonce, "rendered");
      await nextTick();
      expect(root.querySelector(".file-artifact")).toBeNull();
      expect(root.querySelector(".office-stage")!.getAttribute("aria-busy")).toBe("false");
    } finally { app.unmount(); }
  });

  it("times an isolated frame out into the same panel fallback", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("/* trusted */", { status: 200 })));
    const { app, root } = mountOffice(10, async () => new Blob(["zip"]));
    try {
      await vi.advanceTimersByTimeAsync(0);
      const frame = root.querySelector("iframe");
      expect(frame).not.toBeNull();
      expect(frame!.getAttribute("sandbox")).toBe("allow-scripts");
      expect(frame!.getAttribute("srcdoc")).toContain("Content-Security-Policy");
      await vi.advanceTimersByTimeAsync(OFFICE_RENDER_TIMEOUT_MS + 1);
      expect(root.querySelector(".file-artifact")).not.toBeNull();
      expect(root.querySelector(".file-download")).toBeNull();
    } finally { app.unmount(); }
  });
});

describe("shared preview note, asset root and PDF configuration", () => {
  it("keeps the preview accuracy notice in one shared implementation", () => {
    expect(ARTIFACT_PREVIEW_NOTE).toBe("预览仅供快速查看，版式以原文件为准");
    expect(ARTIFACT_PREVIEW_TOO_LARGE).toBe("文件较大，暂不预览");
  });

  it("resolves the release root under a prefixed apps-sdk path and falls back to the product base", () => {
    expect(resolveOfficePreviewAssetRoot(
      "https://example.test/tenant/apps-sdk/current/chunks/chat-abc.js",
      "https://example.test/tenant/",
    )).toBe("https://example.test/tenant/apps-sdk/current/office-preview/");
    expect(resolveOfficePreviewAssetRoot(
      "https://example.test/tenant/assets/index.js",
      "https://example.test/tenant/",
    )).toBe("https://example.test/tenant/office-preview/");
  });

  it("uses local PDF resources without scripting, sandbox module or annotation layer options", () => {
    const options = pdfDocumentOptions(new Uint8Array([1]));
    expect(options).not.toHaveProperty("enableScripting");
    expect(options).not.toHaveProperty("isEvalSupported");
    expect(options).not.toHaveProperty("annotationMode");
    expect(JSON.stringify(options)).not.toContain("pdf.sandbox");
    for (const key of ["cMapUrl", "iccUrl", "standardFontDataUrl", "wasmUrl"]) {
      expect(new URL(options[key] as string).origin).toBe(window.location.origin);
    }
    expect(JSON.stringify(options)).not.toMatch(/cdn\.|unpkg|jsdelivr/);
  });

  it("draws PDF pages at device pixel ratio and renders the positioned text layer", async () => {
    const calls: Record<string, unknown> = {};
    class FakeTextLayer {
      constructor(options: unknown) { calls.textLayer = options; }
      async render() { calls.textRendered = true; }
      cancel() { calls.textCancelled = true; }
    }
    const pdfjs = { TextLayer: FakeTextLayer } as unknown as PdfjsModule;
    const canvas = document.createElement("canvas");
    const context = {};
    canvas.getContext = (() => context) as never;
    const textContainer = document.createElement("div");
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 200 * scale, scale, userUnit: 2 }),
      render: (options: unknown) => { calls.render = options; return { promise: Promise.resolve(), cancel: vi.fn() }; },
      streamTextContent: () => "text-source",
    };
    const drawn = renderPdfPage({ pdfjs, page, canvas, textContainer, scale: 0.5, pixelRatio: 2 });
    await drawn.finished;
    expect([canvas.width, canvas.height]).toEqual([100, 200]);
    expect([canvas.style.width, canvas.style.height]).toEqual(["50px", "100px"]);
    expect((calls.render as { transform: number[] }).transform).toEqual([2, 0, 0, 2, 0, 0]);
    expect(textContainer.style.getPropertyValue("--total-scale-factor")).toBe("1");
    expect(textContainer.style.getPropertyValue("--scale-round-x")).toBe("1px");
    expect(textContainer.style.getPropertyValue("--scale-round-y")).toBe("1px");
    expect(calls.textLayer).toMatchObject({ container: textContainer, textContentSource: "text-source" });
    expect(calls.textRendered).toBe(true);
  });
});
