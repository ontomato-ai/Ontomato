import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, h, nextTick } from "vue";
import { expect, it } from "vitest";
import AttachmentCell from "../renderers/AttachmentCell.vue";
import { cellAttachments } from "../renderers/cell-attachments";

it("recognizes legacy attachment arrays and preserves signed URLs and captions", () => {
  const values = [
    { path: "https://files.test/photo.jpg?signature=abc#view", text: "Photo" },
    { path: "/files/report.PDF?download=1", text: "Report" },
    { path: "https://files.test/archive.zip", text: "Archive" },
  ];
  expect(cellAttachments(JSON.stringify(values))).toEqual([
    { url: values[0].path, caption: "Photo", kind: "image" },
    { url: values[1].path, caption: "Report", kind: "pdf" },
    { url: values[2].path, caption: "Archive", kind: "file" },
  ]);
  expect(cellAttachments("https://files.test/a.png")[0]?.kind).toBe("image");
  expect(cellAttachments('{"path":"/files/report.pdf","text":"Report"}')[0]?.kind).toBe("pdf");
});

it.each([
  "Ordinary text", "https://example.test/", '[{"name":"Business record"}]',
  '{"path":"javascript:alert(1)"}', '{"path":"data:text/html,hello"}',
  '{"path":"//unknown.test/a.png"}', '{"path":"/\\unknown.test/a.png"}',
  '<img src="/files/a.png" onerror="alert(1)">',
])("keeps unsupported or unsafe cell content as literal text: %s", value => {
  expect(cellAttachments(value)).toEqual([]);
});

it("opens an image viewer and gives PDFs a separate-window link", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const app = createApp({ render: () => h(AttachmentCell, { text: JSON.stringify([
    { path: "/files/a.jpg", text: "First photo" },
    { path: "/files/b.png", text: "Second photo" },
    { path: "/files/report.pdf", text: "Report" },
  ]) }) });
  app.mount(root);
  try {
    expect(root.querySelectorAll(".cell-image")).toHaveLength(2);
    const pdf = root.querySelector<HTMLAnchorElement>("a.cell-file")!;
    expect(pdf.getAttribute("href")).toBe("/files/report.pdf");
    expect(pdf.target).toBe("_blank");
    expect(pdf.rel).toContain("noopener");
    root.querySelector<HTMLElement>(".image-open")!.click();
    await nextTick();
    expect(document.body.querySelector(".el-image-viewer__wrapper")).not.toBeNull();
    expect(document.body.querySelector(".el-image-viewer__img")?.getAttribute("src")).toBe("/files/a.jpg");
    document.body.querySelector<HTMLElement>(".el-image-viewer__next")!.click();
    await nextTick();
    expect(document.body.querySelector(".el-image-viewer__img")?.getAttribute("src")).toBe("/files/b.png");
  } finally { app.unmount(); root.remove(); }
});

it("recognizes named download attachments and URLs with spaces without rewriting signed URLs", () => {
  expect(cellAttachments(JSON.stringify([
    { url: "https://files.test/download?id=1&signature=abc", name: "论文.pdf" },
    { path: "/files/研究 图片.png", text: "Figure" },
    { url: "/files/opaque", mimeType: "image/jpeg", name: "Experiment" },
  ]))).toEqual([
    { url: "https://files.test/download?id=1&signature=abc", caption: "论文.pdf", kind: "pdf" },
    { url: "/files/研究 图片.png", caption: "Figure", kind: "image" },
    { url: "/files/opaque", caption: "Experiment", kind: "image" },
  ]);
});

it("opens the clicked image in the row gallery, updates its caption and closes the lightbox", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const gallery = [
    { url: "/files/a.jpg", caption: "First figure", kind: "image" as const },
    { url: "/files/b.png", caption: "Second figure", kind: "image" as const },
  ];
  const app = createApp({ render: () => h(AttachmentCell, {
    text: JSON.stringify({ path: gallery[1].url, text: gallery[1].caption }), gallery,
  }) });
  app.mount(root);
  try {
    root.querySelector<HTMLElement>(".image-open")!.click();
    await nextTick();
    expect(document.body.querySelector(".el-image-viewer__img")?.getAttribute("src")).toBe("/files/b.png");
    expect(document.body.querySelector(".viewer-caption")?.textContent).toBe("Second figure");
    document.body.querySelector<HTMLElement>(".el-image-viewer__prev")!.click();
    await nextTick();
    expect(document.body.querySelector(".viewer-caption")?.textContent).toBe("First figure");
    document.body.querySelector<HTMLElement>(".el-image-viewer__close")!.click();
    await nextTick();
    expect(document.body.querySelector(".el-image-viewer__wrapper")).toBeNull();
  } finally { app.unmount(); root.remove(); }
});

it("keeps file links single-line with ellipsis, full-title hover, non-wrapping badges, and a minimum column width", () => {
  const fullTitle = "Hardware-aware neural architecture search space with depthwise separable convolutions and quantization-friendly layers.pdf";
  const fileRoot = document.createElement("div"); document.body.append(fileRoot);
  const imageRoot = document.createElement("div"); document.body.append(imageRoot);
  const fileApp = createApp({ render: () => h(AttachmentCell, {
    text: JSON.stringify({ path: "/files/paper.pdf", text: fullTitle }),
  }) });
  const imageApp = createApp({ render: () => h(AttachmentCell, {
    text: JSON.stringify({ path: "/files/figure.png", text: "Figure 1" }),
  }) });
  fileApp.mount(fileRoot);
  imageApp.mount(imageRoot);
  try {
    const container = fileRoot.querySelector<HTMLElement>(".cell-attachments")!;
    expect(container.classList.contains("has-files")).toBe(true);
    expect(container.getAttribute("title")).toBe("");

    const link = fileRoot.querySelector<HTMLAnchorElement>("a.cell-file")!;
    expect(link.getAttribute("title")).toBe(fullTitle);
    const caption = link.querySelector<HTMLElement>(".file-caption")!;
    expect(caption.textContent).toBe(fullTitle);
    const kind = link.querySelector<HTMLElement>(".file-kind")!;
    expect(kind.textContent).toBe("PDF");
    expect(link.querySelectorAll("svg")).toHaveLength(2);

    // Image-only cells stay compact without the file-column minimum width.
    const imageContainer = imageRoot.querySelector<HTMLElement>(".cell-attachments")!;
    expect(imageContainer.classList.contains("has-files")).toBe(false);

    // Guard the layout contract in the component stylesheet so table-layout: auto cannot squeeze file cells vertically.
    const source = readFileSync(resolve(__dirname, "../renderers/AttachmentCell.vue"), "utf8");
    const style = source.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? "";
    expect(style).toMatch(/\.cell-attachments\.has-files\s*\{[^}]*min-width:\s*\d+px/);
    expect(style).toMatch(/\.cell-file\s*\{[^}]*white-space:\s*nowrap/);
    expect(style).toMatch(/\.cell-file\s*>\s*svg\s*\{[^}]*flex-shrink:\s*0/);
    expect(style).toMatch(/\.file-caption\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/);
    expect(style).not.toMatch(/\.file-caption\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(style).toMatch(/\.file-kind\s*\{[^}]*flex-shrink:\s*0[^}]*white-space:\s*nowrap/);
  } finally {
    fileApp.unmount(); fileRoot.remove();
    imageApp.unmount(); imageRoot.remove();
  }
});
