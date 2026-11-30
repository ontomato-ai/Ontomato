import { describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, ref } from "vue";
import { MarkdownView } from "@ontomato/foundation-ui/markdown";
import type { AgentArtifactTarget } from "@ontomato/contracts/agent-host";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import AgentArtifactPreview from "../components/AgentArtifactPreview.vue";
import AgentChat from "../components/AgentChat.vue";
import ArtifactCard from "../components/ArtifactCard.vue";
import ArtifactLinkNode from "../components/ArtifactLinkNode.vue";
import ArtifactView from "../components/ArtifactView.vue";
import { messageContextKey, shellContextKey, type ShellContext } from "../context";
import type { ArtifactLinkSlotScope, ArtifactSlotScope, ConversationArtifacts, MessageActionContext, OpenArtifact, RegisteredConversation, RegisteredConversationActions, ShellLabels } from "../types";

const LABELS = {
  placeholder: "Message",
  send: "Send",
  stop: "Stop",
  close: "Close",
  backToFile: "Back",
  download: "Download",
  artifactMissing: "Artifact unavailable",
  elapsed: (time: string) => time,
  working: "The conversation is busy",
} as unknown as ShellLabels;

function makeArtifact(overrides: Partial<RuntimeArtifact> = {}): RuntimeArtifact {
  return {
    id: overrides.id ?? "art-1",
    sessionId: overrides.sessionId ?? "sess-1",
    runId: overrides.runId ?? "run-1",
    toolCallId: null,
    path: overrides.path ?? "outputs/report.md",
    sha256: "a".repeat(64),
    size: overrides.size ?? 120,
    mediaType: overrides.mediaType ?? "text/markdown",
    createdAt: "2026-11-28T00:00:00.000Z",
    seq: overrides.seq ?? 1,
  };
}

function artifactPort(overrides: Partial<ConversationArtifacts> = {}): ConversationArtifacts {
  return {
    resolveArtifact: vi.fn(async (_sessionId, runId, path) => makeArtifact({ runId, path })),
    readArtifact: vi.fn(async () => new Blob(["# Hello\n\nSee [Child](outputs/child.md)"], { type: "text/markdown" })),
    ...overrides,
  };
}

async function flush() {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

describe("ArtifactLinkNode #artifact-link and ArtifactView #artifact slots", () => {
  it("passes artifact metadata, open helper, and default card fallback to #artifact-link", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const opened: OpenArtifact[] = [];
    const artifact = makeArtifact({ path: "outputs/report.md" });
    const receivedScopes: ArtifactLinkSlotScope[] = [];

    const app = createApp(() =>
      h(MarkdownView, {
        content: "See [Quarterly Report](outputs/report.md) and [Deck](outputs/slides.pptx)",
        final: true,
        nodes: { link: ArtifactLinkNode },
      }),
    );
    app.provide(shellContextKey, {
      labels: ref(LABELS),
      slots: {
        artifactLink: (scope: ArtifactLinkSlotScope) => {
          receivedScopes.push(scope);
          if (scope.path.endsWith(".md")) {
            return h("button", { class: "custom-link-card", onClick: scope.open }, `Custom:${scope.title}`);
          }
          return h(scope.fallback.component, scope.fallback.props);
        },
      },
      resolveArtifact: async (_runId: string, path: string) =>
        path.endsWith(".md")
          ? artifact
          : makeArtifact({ id: "ppt-1", path, mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }),
      artifactRevision: ref(0),
      openArtifact: (open: OpenArtifact) => opened.push(open),
      openArtifactKey: ref(null),
      pageLink: () => null,
    } as unknown as ShellContext);
    app.provide(messageContextKey, ref({ runId: "run-1" }));
    app.mount(root);
    try {
      await vi.waitFor(() => expect(root.querySelector(".custom-link-card")).not.toBeNull());
      await vi.waitFor(() => expect(receivedScopes.some((s) => s.path === "outputs/report.md" && s.artifact?.id === "art-1")).toBe(true));
      expect(root.querySelector(".custom-link-card")?.textContent).toBe("Custom:Quarterly Report");
      await vi.waitFor(() => expect(root.querySelector(".artifact-card")).not.toBeNull());
      const pptScope = receivedScopes.find((scope) => scope.path === "outputs/slides.pptx");
      expect(pptScope?.fallback.component).toBe(ArtifactCard);
      expect(root.querySelector(".ppt-artifact")).toBeNull();
      root.querySelector<HTMLButtonElement>(".custom-link-card")!.click();
      expect(opened).toHaveLength(1);
      expect(opened[0]!.artifact.path).toBe("outputs/report.md");
      expect(opened[0]!.title).toBe("Quarterly Report");
    } finally {
      app.unmount();
      root.remove();
    }
  });

  it("uses the generic artifact card for a pptx link without a host slot", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const artifact = makeArtifact({
      path: "outputs/slides.pptx",
      mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    const app = createApp(() =>
      h(MarkdownView, {
        content: "See [Deck](outputs/slides.pptx)",
        final: true,
        nodes: { link: ArtifactLinkNode },
      }),
    );
    app.provide(shellContextKey, {
      labels: ref(LABELS),
      slots: {},
      resolveArtifact: async () => artifact,
      artifactRevision: ref(0),
      openArtifact: vi.fn(),
      openArtifactKey: ref(null),
      pageLink: () => null,
    } as unknown as ShellContext);
    app.provide(messageContextKey, ref({ runId: "run-1" }));
    app.mount(root);
    try {
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>(".artifact-card")?.disabled).toBe(false));
      expect(root.querySelector(".artifact-card__title")?.textContent).toBe("Deck");
      expect(root.querySelector(".ppt-artifact")).toBeNull();
    } finally {
      app.unmount();
      root.remove();
    }
  });

  it("passes default renderer fallback to #artifact slot in ArtifactView", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const artifact = makeArtifact({ path: "outputs/note.txt", mediaType: "text/plain" });
    const captured: ArtifactSlotScope[] = [];
    const app = createApp(() =>
      h(ArtifactView, {
        runId: "run-1",
        path: "outputs/note.txt",
        title: "Note",
        presentation: "panel",
        artifact,
      }),
    );
    app.provide(shellContextKey, {
      labels: ref(LABELS),
      artifactRenderers: ref([]),
      artifactRevision: ref(0),
      slots: {
        artifact: (scope: ArtifactSlotScope) => {
          captured.push(scope);
          return h("div", { class: "custom-artifact-wrapper" }, [
            h("span", { class: "custom-title" }, scope.title),
            h(scope.fallback.component, scope.fallback.props),
          ]);
        },
      },
      resolveArtifact: async () => artifact,
      readArtifact: async () => new Blob(["hello world"], { type: "text/plain" }),
      openArtifact: vi.fn(),
      openArtifactKey: ref(null),
      pageLink: () => null,
    } as unknown as ShellContext);
    app.mount(root);
    try {
      await flush();
      expect(root.querySelector(".custom-artifact-wrapper")).not.toBeNull();
      expect(root.querySelector(".custom-title")?.textContent).toBe("Note");
      expect(captured[0]?.component).toBe(captured[0]?.fallback.component);
      expect(captured[0]?.props.artifact.id).toBe("art-1");
    } finally {
      app.unmount();
      root.remove();
    }
  });
});

describe("AgentChat registered conversation rendering", () => {
  function emptyConversation(): RegisteredConversation {
    return {
      sessionId: null, session: null, messages: [], runs: [], pendingMessages: [], pendingQuestions: [],
      tasks: null, artifacts: [], busy: false, sending: false, loading: false, loadingOlder: false,
      hasOlder: false, loadError: null, olderError: null, sendError: null, pendingInput: null, historyRevision: 0,
    };
  }

  function completedConversation(input: string, reply: string): RegisteredConversation {
    const date = "2026-11-28T00:00:00.000Z";
    const sessionId = "sess-1";
    const runId = "run-1";
    return {
      ...emptyConversation(), sessionId,
      session: { id: sessionId, agentId: "agent-a", applicationId: "agents", title: "Report", origin: "user",
        workspaceId: "ws-1", latestRun: null, createdAt: date, updatedAt: date },
      messages: [
        { id: "m1", runId, messageSeq: 1, contextSeq: 1, message: { role: "user", content: input, timestamp: 1 } },
        { id: "answer", runId, messageSeq: 2, contextSeq: 2, message: {
          role: "assistant", content: [{ type: "text", text: reply }], timestamp: 2, stopReason: "stop",
        } },
      ],
      runs: [{ id: runId, status: "stopped", stopReason: "stop", errorMessage: null, answerMessageId: "answer",
        workspaceCommit: "a".repeat(40), createdAt: date, finishedAt: date, process: [] }],
    };
  }

  const actions: RegisteredConversationActions = {
    send: vi.fn(), cancel: vi.fn(), retry: vi.fn(), loadOlder: vi.fn(),
    answerQuestion: vi.fn(), observeTaskProcess: vi.fn(),
  };

  it("selects an artifact in the transcript and leaves its preview to the enclosing panel", async () => {
    const root = document.createElement("div");
    const conversation = completedConversation("Generate report", "See [Report](outputs/report.md)");
    const artifact = ref<AgentArtifactTarget | null>(null);
    const artifacts = artifactPort();
    const app = createApp(() => h(AgentChat, {
      conversation, actions, artifacts, agent: null, labels: LABELS, artifact: artifact.value,
      "onUpdate:artifact": target => { artifact.value = target; },
    }));
    app.mount(root);
    try {
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>(".artifact-card")?.disabled).toBe(false));
      root.querySelector<HTMLButtonElement>(".artifact-card")!.click();
      await nextTick();
      expect(artifacts.resolveArtifact).toHaveBeenCalledWith("sess-1", "run-1", "outputs/report.md");
      expect(artifact.value).toEqual({ sessionId: "sess-1", runId: "run-1", path: "outputs/report.md", title: "Report" });
      expect(root.querySelector(".side-panel")).toBeNull();
      expect(root.querySelector(".artifact-card")?.classList.contains("active")).toBe(true);
    } finally { app.unmount(); }
  });

  it("supports a replacement empty page, a welcome above the composer and custom input with an inline artifact", async () => {
    const root = document.createElement("div");
    const conversation = ref(emptyConversation());
    const useEmpty = ref(true);
    const artifacts = artifactPort();
    const app = createApp(() => h(AgentChat, {
      conversation: conversation.value, actions, artifacts, agent: null, labels: LABELS,
      inlineArtifactAlreadyShown: (_runId, path) => path === "outputs/report.md",
      customInput: text => text.startsWith("CUSTOM:"),
    }, {
      ...(useEmpty.value && { "conversation-empty": () => h("div", { class: "custom-empty-page" }, "Start from template") }),
      welcome: () => h("div", { class: "custom-welcome" }, "Welcome panel"),
      input: ({ text }: { text: string }) => h("div", { class: "custom-user-input" }, `Rendered:${text}`),
    }));
    app.mount(root);
    try {
      expect(root.querySelector(".custom-empty-page")?.textContent).toBe("Start from template");
      expect(root.querySelector("textarea")).toBeNull();
      useEmpty.value = false;
      await nextTick();
      expect(root.querySelector(".custom-welcome")?.textContent).toBe("Welcome panel");
      expect(root.querySelector("textarea")).not.toBeNull();
      conversation.value = completedConversation("CUSTOM:payload", "See [Report](outputs/report.md)");
      await vi.waitFor(() => expect(root.querySelector(".custom-user-input")?.textContent).toBe("Rendered:CUSTOM:payload"));
      expect(root.querySelector(".artifact-card")).toBeNull();
      expect(root.textContent).toContain("Report");
    } finally { app.unmount(); }
  });

  it("passes the message and workspace commit to a footer action alongside Copy", async () => {
    const root = document.createElement("div");
    const conversation = completedConversation("Update panel", "Panel updated.");
    const received: MessageActionContext[] = [];
    const app = createApp(() => h(AgentChat, {
      conversation, actions, artifacts: artifactPort(), agent: null,
      labels: { ...LABELS, copy: "Copy" },
    }, {
      "message-actions": (scope: MessageActionContext) => {
        received.push(scope);
        return h("button", { class: "host-message-action" }, scope.runId);
      },
    }));
    app.mount(root);
    try {
      await vi.waitFor(() => expect(root.querySelector(".response-footer .actions .host-message-action")).not.toBeNull());
      expect(root.querySelectorAll(".host-message-action")).toHaveLength(1);
      expect(root.querySelector('.response-footer .actions button[aria-label="Copy"]')).not.toBeNull();
      expect(received.at(-1)).toEqual({ sessionId: "sess-1", runId: "run-1", messageId: "answer",
        text: "Panel updated.", workspaceId: "ws-1", workspaceCommit: "a".repeat(40) });
    } finally { app.unmount(); }
  });
});

function visiblePanelDownloads(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>(".panel-download-button")]
    .filter((button) => button.closest<HTMLElement>(".side-panel")?.style.display !== "none");
}

describe("AgentArtifactPreview standalone component", () => {
  it("resolves target, navigates nested artifact links via shared trail, steps back, closes, and keeps the panel download for .pptx", async () => {
    const parentArtifact = makeArtifact({ id: "art-parent", path: "outputs/parent.md" });
    const childArtifact = makeArtifact({ id: "art-child", path: "outputs/child.md" });
    const pptArtifact = makeArtifact({
      id: "art-ppt",
      path: "outputs/deck.pptx",
      mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    const archiveArtifact = makeArtifact({ id: "art-archive", path: "outputs/archive.zip", mediaType: "application/zip" });
    const client = artifactPort({
      resolveArtifact: vi.fn(async (_sessionId: string, _runId: string, path: string) => {
        if (path === "outputs/parent.md") return parentArtifact;
        if (path === "outputs/child.md") return childArtifact;
        if (path === "outputs/deck.pptx") return pptArtifact;
        if (path === "outputs/archive.zip") return archiveArtifact;
        return null;
      }),
      readArtifact: vi.fn(async (artifact: RuntimeArtifact) => {
        if (artifact.path === "outputs/parent.md") {
          return new Blob(["Parent body\n\n![Archive](outputs/archive.zip)\n\nSee [Child Report](outputs/child.md)"], { type: "text/markdown" });
        }
        return new Blob(["Child body"], { type: "text/markdown" });
      }),
    });

    const parentTarget: AgentArtifactTarget = {
      sessionId: "sess-1",
      runId: "run-1",
      path: "outputs/parent.md",
      title: "Parent Report",
    };

    const state = reactive<{ artifact: AgentArtifactTarget | null }>({ artifact: parentTarget });
    const updates: Array<AgentArtifactTarget | null> = [];
    const root = document.createElement("div");
    document.body.append(root);

    const app = createApp(() =>
      h(AgentArtifactPreview, {
        client,
        labels: LABELS,
        artifact: state.artifact,
        inline: true,
        "onUpdate:artifact": (next: AgentArtifactTarget | null) => {
          updates.push(next);
          state.artifact = next;
        },
      }, {
        "artifact-actions": ({ title }: { title: string }) => h("span", { class: "header-custom-action" }, `Act:${title}`),
      }),
    );
    app.mount(root);
    try {
      await vi.waitFor(() => expect(root.querySelector(".panel-title")?.textContent).toBe("Parent Report"));
      expect(root.querySelector(".header-custom-action")?.textContent).toBe("Act:Parent Report");
      expect(root.querySelectorAll(".panel-download-button")).toHaveLength(1);
      await vi.waitFor(() => expect(root.querySelector(".file-title")?.textContent).toBe("Archive"));
      expect(root.querySelector(".file-download")).toBeNull();

      // Click nested artifact card inside parent Markdown.
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>(".artifact-card")?.disabled).toBe(false));
      root.querySelector<HTMLButtonElement>(".artifact-card")!.click();
      await vi.waitFor(() => expect(updates.at(-1)).toEqual({
        sessionId: "sess-1",
        runId: "run-1",
        path: "outputs/child.md",
        title: "Child Report",
      }));
      expect(visiblePanelDownloads(root)).toHaveLength(1);

      // Click Back to return to parent artifact.
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('button[aria-label="Back"]')).not.toBeNull());
      root.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click();
      await vi.waitFor(() => expect(updates.at(-1)).toEqual(parentTarget));
      expect(visiblePanelDownloads(root)).toHaveLength(1);

      // Click Close on root item to emit null.
      await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('button[aria-label="Close"]')).not.toBeNull());
      root.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
      await vi.waitFor(() => expect(updates.at(-1)).toBeNull());

      // Open a .pptx artifact; the preview frame still owns its download entry.
      state.artifact = { sessionId: "sess-1", runId: "run-1", path: "outputs/deck.pptx", title: "Deck" };
      await vi.waitFor(() => expect(root.querySelector(".panel-title")?.textContent).toBe("Deck"));
      await vi.waitFor(() => expect(root.querySelector(".file-title")?.textContent).toBe("Deck"));
      expect(visiblePanelDownloads(root)).toHaveLength(1);
      expect(root.querySelector(".file-download")).toBeNull();
    } finally {
      app.unmount();
      root.remove();
    }
  });

  it("keeps nested fallback files and linked cards inside a panel artifact from adding downloads", async () => {
    const artifacts = new Map<string, RuntimeArtifact>([
      ["outputs/parent.md", makeArtifact({ id: "art-parent", path: "outputs/parent.md" })],
      ["outputs/archive.zip", makeArtifact({ id: "art-archive", path: "outputs/archive.zip", mediaType: "application/zip" })],
      ["outputs/deck-link.pptx", makeArtifact({ id: "art-deck", path: "outputs/deck-link.pptx", mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" })],
      ["outputs/child.md", makeArtifact({ id: "art-child", path: "outputs/child.md" })],
      ["outputs/nested.zip", makeArtifact({ id: "art-nested", path: "outputs/nested.zip", mediaType: "application/zip" })],
    ]);
    const client = artifactPort({
      resolveArtifact: vi.fn(async (_sessionId: string, _runId: string, path: string) => artifacts.get(path) ?? null),
      readArtifact: vi.fn(async (artifact: RuntimeArtifact) => {
        if (artifact.path === "outputs/parent.md") {
          return new Blob([
            "Parent body\n\n![Archive](outputs/archive.zip)\n\n[Deck Link](outputs/deck-link.pptx)\n\n![Child Report](outputs/child.md)",
          ], { type: "text/markdown" });
        }
        if (artifact.path === "outputs/child.md") {
          return new Blob(["Child body\n\n![Nested Zip](outputs/nested.zip)"], { type: "text/markdown" });
        }
        return new Blob(["file"]);
      }),
    });
    const root = document.createElement("div");
    document.body.append(root);
    const app = createApp(() =>
      h(AgentArtifactPreview, {
        client,
        labels: LABELS,
        artifact: { sessionId: "sess-1", runId: "run-1", path: "outputs/parent.md", title: "Parent" },
        inline: true,
      }),
    );
    app.mount(root);
    try {
      await vi.waitFor(() => {
        const titles = [...root.querySelectorAll(".file-title")].map((node) => node.textContent);
        expect(titles).toEqual(expect.arrayContaining(["Archive", "Nested Zip"]));
        expect(root.querySelector(".artifact-card__title")?.textContent).toBe("Deck Link");
      });
      expect(root.querySelector(".ppt-artifact")).toBeNull();
      expect(root.querySelector(".file-download")).toBeNull();
      expect(visiblePanelDownloads(root)).toHaveLength(1);
    } finally {
      app.unmount();
      root.remove();
    }
  });

  it("keeps exactly one frame download when the header is hidden", async () => {
    const archiveArtifact = makeArtifact({ id: "art-archive", path: "outputs/archive.zip", mediaType: "application/zip" });
    const client = artifactPort({
      resolveArtifact: vi.fn(async () => archiveArtifact),
      readArtifact: vi.fn(async () => new Blob(["zip"], { type: "application/zip" })),
    });
    const root = document.createElement("div");
    document.body.append(root);
    const app = createApp(() =>
      h(AgentArtifactPreview, {
        client,
        labels: LABELS,
        artifact: { sessionId: "sess-1", runId: "run-1", path: "outputs/archive.zip", title: "Archive" },
        inline: true,
        showHeader: false,
      }),
    );
    app.mount(root);
    try {
      await vi.waitFor(() => expect(root.querySelector(".file-title")?.textContent).toBe("Archive"));
      expect(root.querySelector(".panel-header")).toBeNull();
      expect(root.querySelector(".panel-download-strip")).not.toBeNull();
      expect(root.querySelectorAll(".panel-download-button")).toHaveLength(1);
      expect(root.querySelector(".file-download")).toBeNull();
    } finally {
      app.unmount();
      root.remove();
    }
  });
});
