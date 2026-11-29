import { createApp, h, nextTick, ref } from "vue";
import { beforeEach, expect, it, vi } from "vitest";
import { saveBlob } from "../artifacts";
import ShellSidePanel from "../components/ShellSidePanel.vue";
import { shellContextKey, type ShellContext } from "../context";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";

vi.mock("../components/ArtifactView.vue", () => ({ default: { template: "<div />" } }));
vi.mock("../artifacts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../artifacts")>();
  return { ...actual, saveBlob: vi.fn() };
});

const saveBlobMock = vi.mocked(saveBlob);

function artifact(overrides: Partial<RuntimeArtifact> = {}): RuntimeArtifact {
  return {
    id: "a1",
    sessionId: "s1",
    runId: "r1",
    toolCallId: null,
    path: "outputs/deck.pptx",
    sha256: "a".repeat(64),
    size: 128,
    mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    createdAt: "2026-11-28T01:02:03.000Z",
    seq: 1,
    ...overrides,
  };
}

function mountPanel(options: {
  readArtifact: (artifact: RuntimeArtifact) => Promise<Blob>;
  showHeader?: boolean;
}) {
  const root = document.createElement("div");
  document.body.append(root);
  const file = artifact();
  const app = createApp({
    render: () => h(ShellSidePanel, {
      open: { key: "k", artifact: file, title: "Deck" },
      showHeader: options.showHeader ?? true,
    }),
  });
  app.provide(shellContextKey, {
    labels: ref({ download: "Download", close: "Close", loading: "Loading", downloadFailed: "Download failed" }),
    slots: {},
    readArtifact: options.readArtifact,
  } as unknown as ShellContext);
  app.mount(root);
  return { app, root, file };
}

beforeEach(() => {
  saveBlobMock.mockClear();
});

it("uses the shared artifact download name and disables the frame entry while saving", async () => {
  let finish!: (blob: Blob) => void;
  const mounted = mountPanel({
    readArtifact: vi.fn(async () => new Promise<Blob>((resolve) => { finish = resolve; })),
  });
  try {
    const button = mounted.root.querySelector<HTMLButtonElement>(".panel-download-button")!;
    button.click();
    await nextTick();
    expect(button.disabled).toBe(true);

    finish(new Blob(["pptx"]));
    await vi.waitFor(() => expect(saveBlobMock).toHaveBeenCalledTimes(1));
    expect(saveBlobMock.mock.calls[0]?.[1]).toBe("deck 2026-11-28_01-02-03.000Z.pptx");
    await vi.waitFor(() => expect(button.disabled).toBe(false));
  } finally {
    mounted.app.unmount();
    mounted.root.remove();
  }
});

it("shows download failure in the panel frame", async () => {
  const mounted = mountPanel({ readArtifact: vi.fn(async () => { throw new Error("read failed"); }) });
  try {
    mounted.root.querySelector<HTMLButtonElement>(".panel-download-button")!.click();
    await vi.waitFor(() => expect(mounted.root.querySelector(".panel-download-error")?.textContent).toBe("Download failed"));
  } finally {
    mounted.app.unmount();
    mounted.root.remove();
  }
});

it("keeps one frame download strip when the header is hidden", async () => {
  const mounted = mountPanel({
    readArtifact: vi.fn(async () => new Blob(["pptx"])),
    showHeader: false,
  });
  try {
    await nextTick();
    expect(mounted.root.querySelector(".panel-header")).toBeNull();
    const strip = mounted.root.querySelector(".panel-download-strip");
    expect(strip).not.toBeNull();
    expect(strip?.nextElementSibling?.classList.contains("panel-body")).toBe(true);
    expect(mounted.root.querySelectorAll(".panel-download-button")).toHaveLength(1);
  } finally {
    mounted.app.unmount();
    mounted.root.remove();
  }
});
