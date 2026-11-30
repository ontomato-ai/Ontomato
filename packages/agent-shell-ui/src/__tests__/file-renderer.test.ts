import { createApp, h, ref } from "vue";
import { expect, it } from "vitest";
import FileRenderer from "../renderers/FileRenderer.vue";
import { panelArtifactContentKey, shellContextKey, type ShellContext } from "../context";

function mountFileRenderer(presentation: "inline" | "panel", panelArtifactContent = false, path = "outputs/archive.zip") {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({
    render: () => h(FileRenderer, {
      artifact: { id: "a1", runId: "r1", path, size: 128, createdAt: "2026-11-29T00:00:00.000Z" } as never,
      title: "Archive",
      presentation,
      read: async () => new Blob(["zip"]),
    }),
  });
  app.provide(shellContextKey, {
    labels: ref({ download: "Download", loading: "Loading", downloadFailed: "Download failed" }),
  } as unknown as ShellContext);
  app.provide(panelArtifactContentKey, ref(panelArtifactContent));
  app.mount(root);
  return { app, root };
}

it("keeps its own download only when embedded inline without a panel frame", () => {
  const inline = mountFileRenderer("inline");
  try {
    expect(inline.root.querySelector(".file-download")).not.toBeNull();
  } finally {
    inline.app.unmount();
    inline.root.remove();
  }

  const panel = mountFileRenderer("panel");
  try {
    expect(panel.root.querySelector(".file-download")).toBeNull();
    expect(panel.root.querySelector(".file-title")?.textContent).toBe("Archive");
    const meta = panel.root.querySelector(".file-meta");
    expect(meta?.textContent).toContain("128 B");
    expect(meta?.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-29T00:00:00.000Z");
  } finally {
    panel.app.unmount();
    panel.root.remove();
  }
});

it("does not give a nested attachment its own download inside a panel artifact", () => {
  const nested = mountFileRenderer("inline", true);
  try {
    expect(nested.root.querySelector(".file-download")).toBeNull();
    expect(nested.root.querySelector(".file-title")?.textContent).toBe("Archive");
  } finally {
    nested.app.unmount();
    nested.root.remove();
  }
});

it("uses the same generic file fallback and download label for a pptx file", () => {
  const ppt = mountFileRenderer("inline", false, "outputs/deck.pptx");
  try {
    expect(ppt.root.querySelector(".file-meta")?.textContent).toContain("PPTX");
    expect(ppt.root.querySelector(".file-meta time")?.getAttribute("datetime")).toBe("2026-11-29T00:00:00.000Z");
    expect(ppt.root.querySelector(".file-download")?.textContent?.trim()).toBe("Download");
  } finally {
    ppt.app.unmount();
    ppt.root.remove();
  }
});
