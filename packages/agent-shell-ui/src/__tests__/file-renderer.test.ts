import { createApp, h, ref } from "vue";
import { expect, it } from "vitest";
import FileRenderer from "../renderers/FileRenderer.vue";
import { shellContextKey, type ShellContext } from "../context";

function mountFileRenderer(presentation: "inline" | "panel") {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({
    render: () => h(FileRenderer, {
      artifact: { id: "a1", runId: "r1", path: "outputs/archive.zip", size: 128, createdAt: "2026-11-29T00:00:00.000Z" } as never,
      title: "Archive",
      presentation,
      read: async () => new Blob(["zip"]),
    }),
  });
  app.provide(shellContextKey, {
    labels: ref({ download: "Download", loading: "Loading", downloadFailed: "Download failed" }),
  } as unknown as ShellContext);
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
  } finally {
    panel.app.unmount();
    panel.root.remove();
  }
});
