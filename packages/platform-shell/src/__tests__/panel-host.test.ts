import type { ProductDefinitionRevision } from "@ontomato/contracts/product-subscriptions";
import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { effectScope, nextTick, ref, shallowRef } from "vue";
import type { ApplicationPanelUse, ProductPanel } from "@ontomato/contracts/product-panels";
import { panelAddress, panelAddressState } from "@ontomato/contracts/panel-host";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import PanelHost from "../PanelHost.vue";
import {
  usePanelInstance,
  type DirectPanelRun,
  type PanelHostLabels,
  type PanelHostPort,
} from "../panel-host";

/*
 * The host loads one panel per application use, keeps each instance's state to itself, and hands a changed definition to
 * the instances that use it: a changed projection reaches every instance whose panel names it, a changed panel reaches
 * its own instances and nothing else, and never over a form the reader has unsaved. The mistakes these catch are what
 * the trial exists to rule out: two uses of one panel sharing a selection, a change to X reaching some but not all of
 * the panels that use it, and a reader's unsaved form replaced by a definition change.
 */

const SCHEDULED_TASK = "platform:Trigger";

/** The host's words, as the platform supplies them in the reader's language. */
const labels: PanelHostLabels = {
  notStarted: "Not started",
  failures: { fileUnavailable: "Could not load {file}", scriptThrew: "Script failed", scriptRejected: "Script rejected" },
  content: { styleOutside: "Style outside" },
  refresh: "Refresh",
};

/** Panel P: a task list, the task's form and a button that runs it. Its list and summary are the shared projection X. */
const panelP = definePanel({
  state: {
    selectedTask: { type: { kind: "object", objectType: SCHEDULED_TASK }, deepLink: true },
    search: { type: { kind: "scalar", type: "string" } },
  },
  members: {
    tasks: { target: { projectionId: "projection-x" } },
    taskForm: { target: { projectionId: "projection-task-form" }, inputs: { task: { state: "selectedTask" } } },
  },
});

/** Panel Q: the same projection X and nothing of P. */
const panelQ = definePanel({
  state: { selectedTask: { type: { kind: "object", objectType: SCHEDULED_TASK }, deepLink: true } },
  members: { summary: { target: { projectionId: "projection-x" }, inputs: { task: { state: "selectedTask" } } } },
});

function record(id: string, name: string, manifest: ProductPanel["manifest"]): ProductPanel {
  return {
    id,
    domainId: "domain-1",
    ownerId: "owner-1",
    revision: 1,
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
    editable: true,
    name,
    description: "",
    visibility: "domain",
    content: { html: `<div id="app"></div>`, module: `import {mountPanel} from "@ontomato/sdk/panel";` },
    manifest,
  };
}

function useRelation(id: string, pageKey: string, panelId: string, path: string): ApplicationPanelUse {
  return {
    id,
    names: { en: String(id) },
    pageKey,
    panelId,
    path,
  };
}

/**
 * A platform serving the records it holds, with the reads a host makes and the notices it hears. `port(useId)` is the
 * host for one use relation of the application. Frames are the windows a host registers, kept so a test can read what
 * the host posted into them.
 */
function platform(input: { applicationId?: string; panels: Map<string, ProductPanel>; uses: ApplicationPanelUse[] }) {
  const listeners = new Set<(revisions: readonly ProductDefinitionRevision[]) => void>();
  /** Each started instance of a panel with a module, by use: what the host gave it, and what it was told since. */
  const coded = new Map<string, {
    run: DirectPanelRun;
    projectionsChanged: { id: string; revision?: number }[][];
    addresses: string[];
    invoked: string[];
    statePatches: Record<string, unknown>[];
    stateCalls: unknown[][];
  }>();
  const frames = new Map<Window, unknown[]>();
  const sent = new WeakMap<Window, unknown[]>();
  const stand = {
    port(useId: string): PanelHostPort {
      const use = input.uses.find(candidate => candidate.id === useId)!;
      return {
        source: async () => ({ kind: "registered", applicationId: input.applicationId ?? "app-a", use, ...(await stand.panel(use.panelId)) }),
        pageKey: use.pageKey,
        use: { applicationId: input.applicationId ?? "app-a", useId: use.id },
        panel: stand.panel,
        // The panel runs in the platform's document, started here.
        coded: async (_source, run) => {
          if (stand.codedFailure) throw stand.codedFailure;
          const started = {
            run,
            projectionsChanged: [] as { id: string; revision?: number }[][],
            addresses: [] as string[],
            invoked: [] as string[],
            statePatches: [] as Record<string, unknown>[],
            stateCalls: [] as unknown[][],
          };
          coded.set(use.id, started);
          // The instance runs: it reports its state at the address it was given.
          run.state(run.initial, run.url());
          return {
            refresh() {}, activate() {}, dispose() {},
            address: url => { started.addresses.push(url); },
            publicState: () => Object.assign({}, run.initial, ...started.statePatches),
            findBlockedForms: () => [],
            checkAgentStateChange: async () => ({ ok: true as const }),
            guardStateChange: async () => true,
            setState: (...args: unknown[]) => {
              const patch = args[0] as Record<string, unknown>;
              started.statePatches.push({ ...patch });
              started.stateCalls.push([{ ...patch }, ...args.slice(1)]);
            },
            invoke: id => { started.invoked.push(id); return Promise.resolve(`answer of ${id}`); },
            projectionsChanged: projections => { started.projectionsChanged.push([...projections]); },
          };
        },
        snapshot: stand.snapshot,
        mode: stand.mode,
      };
    },
    panel: async (panelId: string) => ({ panel: input.panels.get(panelId)! }),
    snapshot: async (id: string) => ({ panel: { id, revision: input.panels.get(id)!.revision }, projections: [] }),
    mode: {
      kind: "author" as const,
      definitions: {
        observe(_targets, listener) {
          listeners.add(listener);
          return { replace() {}, close: () => listeners.delete(listener) };
        },
      },
    } satisfies PanelHostPort["mode"],
    changed: (revision: ProductDefinitionRevision) => listeners.forEach(listener => listener([revision])),
    /** What the host gave the instance it started for a use, and what it told it since. */
    started: (useId: string) => coded.get(useId)!,
    /** Why the next panel with a module fails to start, when it should. */
    codedFailure: undefined as Error | undefined,
  };
  return stand;
}

describe("the panel host", () => {
  it("opens one instance per application use, each from its own relation and record", async () => {
    const panels = new Map([
      ["panel-p", record("panel-p", "Scheduled tasks", panelP)],
      ["panel-q", record("panel-q", "Task summary", panelQ)],
    ]);
    const port = platform({
      panels,
      uses: [
        useRelation("use-a", "schedules", "panel-p", "/a/schedules"),
        useRelation("use-b", "schedules", "panel-p", "/b/schedules"),
        useRelation("use-q", "task-summary", "panel-q", "/summary"),
      ],
    });
    const scope = effectScope();
    const open = (useId: string) =>
      scope.run(() => usePanelInstance(port.port(useId), { labels, label: (source) => source.kind === "registered" ? source.panel.name : "", address: () => `/applications/app-a/${useId}`, initial: () => ({}) }))!;
    const a = open("use-a");
    const b = open("use-b");
    const q = open("use-q");
    await Promise.all([a.ready, b.ready, q.ready]);

    // Three instances, each from its own use relation: two of panel P and one of Q.
    const panelOf = (view: typeof a) => view.source.value?.kind === "registered" ? view.source.value.panel.id : null;
    expect(panelOf(a)).toBe("panel-p");
    expect(panelOf(b)).toBe("panel-p");
    expect(panelOf(q)).toBe("panel-q");
    // Each has its own address — the page's, kept as it is — and each draws its own panel's document.
    expect(a.address.value).toBe("/applications/app-a/use-a");
    expect(b.address.value).toBe("/applications/app-a/use-b");
    expect(q.address.value).toBe("/applications/app-a/use-q");
    expect(a.state.value).toEqual({});
    expect(b.state.value).toEqual({});
    scope.stop();
  });

  it("starts a panel without a script module in the platform document", async () => {
    const withoutModule = record("panel-plain", "Plain panel", definePanel({ state: {}, members: {} }));
    withoutModule.content = { html: '<div id="app"><p>Plain panel content</p></div>' };
    const panels = new Map([[withoutModule.id, withoutModule]]);
    const port = platform({ panels, uses: [useRelation("use-plain", "plain", withoutModule.id, "/a/plain")] });
    const scope = effectScope();
    const view = scope.run(() => usePanelInstance(port.port("use-plain"), { labels, label: () => "Plain panel", address: () => "/a/plain", initial: () => ({}) }))!;
    await view.ready;
    await vi.waitFor(() => expect(view.direct.value).not.toBeNull());
    expect(view.error.value).toBe("");
    expect(view.displayLoad.value.status).not.toBe("error");
    scope.stop();
  });

  it("hands a changed projection to every instance whose panel names it, and only to those", async () => {
    const panels = new Map([
      ["panel-p", record("panel-p", "Scheduled tasks", panelP)],
      ["panel-q", record("panel-q", "Task summary", panelQ)],
      ["panel-r", record("panel-r", "Application only", definePanel({ state: {}, members: { form: { target: { projectionId: "projection-other" } } } }))],
    ]);
    const port = platform({
      panels,
      uses: [
        useRelation("use-a", "schedules", "panel-p", "/a/schedules"),
        useRelation("use-b", "schedules", "panel-p", "/b/schedules"),
        useRelation("use-q", "task-summary", "panel-q", "/summary"),
        useRelation("use-r", "application", "panel-r", "/r"),
      ],
    });
    const scope = effectScope();
    const open = (useId: string) =>
      scope.run(() => usePanelInstance(port.port(useId), { labels, label: (source) => source.kind === "registered" ? source.panel.name : "", address: () => `/applications/app-a/${useId}`, initial: () => ({}) }))!;
    const a = open("use-a");
    const b = open("use-b");
    const q = open("use-q");
    const r = open("use-r");
    await Promise.all([a.ready, b.ready, q.ready, r.ready]);
    // X changes: both uses of P and Q are told, each its own instance; the panel that does not use X is not.
    port.changed({ kind: "projection", id: "projection-x", revision: 2 });
    for (const useId of ["use-a", "use-b", "use-q"])
      await vi.waitFor(() => expect(port.started(useId).projectionsChanged).toContainEqual([{ id: "projection-x", revision: 2 }]));
    expect(port.started("use-r").projectionsChanged).toEqual([]);
    scope.stop();
  });

  it("re-reads a changed panel by its ID, and never over a form the reader has unsaved", async () => {
    const panels = new Map([
      ["panel-p", record("panel-p", "Scheduled tasks", panelP)],
      ["panel-q", record("panel-q", "Task summary", panelQ)],
    ]);
    const port = platform({
      panels,
      uses: [
        useRelation("use-a", "schedules", "panel-p", "/a/schedules"),
        useRelation("use-q", "task-summary", "panel-q", "/summary"),
      ],
    });
    const scope = effectScope();
    const a = scope.run(() => usePanelInstance(port.port("use-a"), { labels, label: (source) => source.kind === "registered" ? source.panel.name : "", address: () => "/applications/app-a/a/schedules", initial: () => ({}) }))!;
    const q = scope.run(() => usePanelInstance(port.port("use-q"), { labels, label: (source) => source.kind === "registered" ? source.panel.name : "", address: () => "/applications/app-a/summary", initial: () => ({}) }))!;
    await Promise.all([a.ready, q.ready]);
    // The reader is editing: the instance says so, and the record that arrives meanwhile waits.
    port.started("use-a").run.dirty(true);
    const shown = a.direct.value;
    panels.set("panel-p", { ...record("panel-p", "Scheduled tasks, rearranged", panelP), revision: 2 });
    port.changed({ kind: "panel", id: "panel-p", revision: 2 });
    // The form on screen is not replaced while it has unsaved changes: neither the record it draws nor its instance.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(a.source.value?.kind === "registered" && a.source.value.panel.name).toBe("Scheduled tasks");
    expect(a.direct.value).toBe(shown);

    // The reader saves: now the changed panel is shown.
    port.started("use-a").run.dirty(false);
    await vi.waitFor(() => expect(a.source.value?.kind === "registered" && a.source.value.panel.name).toBe("Scheduled tasks, rearranged"));
    expect(q.source.value?.kind === "registered" && q.source.value.panel.name).toBe("Task summary");
    scope.stop();
  });

  it("keeps a page's other parameters, and replaces only its own declared deep-link state", () => {
    expect(panelAddress("/a/schedules?tab=runs&selectedTask=task-0", { selectedTask: null }, panelP)).toBe(
      "/a/schedules?tab=runs",
    );
    expect(panelAddress("/a/schedules?tab=runs", { selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-1" } }, panelP)).toBe(
      "/a/schedules?tab=runs&selectedTask=task-1",
    );
    // No state is no parameter: an address is the same page whether or not the reader has selected something in it.
    expect(panelAddress("/a/schedules?tab=runs&selectedTask=task-0", {}, panelP)).toBe("/a/schedules?tab=runs");
    expect(panelAddress("/a/schedules", {}, panelP)).toBe("/a/schedules");
  });

  it("applies external state and accepts reader selections without echoing them to the instance", async () => {
    const selected = (primaryKey: string) => ({ selectedTask: { className: SCHEDULED_TASK, primaryKey } });
    const initial = shallowRef(selected("task-1"));
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    const scope = effectScope();
    const a = scope.run(() =>
      usePanelInstance(port.port("use-a"), { labels,
        label: (source) => source.kind === "registered" ? source.panel.name : "",
        address: () => "/applications/app-a/a/schedules",
        initial: () => initial.value,
      }),
    )!;
    await a.ready;
    const instance = port.started("use-a");
    const bootAddress = a.address.value;
    expect(a.state.value).toEqual(initial.value);

    // The reader chooses another task: the address follows, and the instance is not told what it said itself.
    instance.run.state(selected("task-2"), bootAddress);
    initial.value = selected("task-2");
    await nextTick();
    expect(panelAddressState(a.address.value, panelP)).toEqual(initial.value);
    expect(instance.addresses).toEqual([]);

    // The address changes outside it: the instance is told, and a late report for the old address changes nothing.
    initial.value = selected("task-0");
    await nextTick();
    const requested = panelAddress("/applications/app-a/a/schedules", initial.value, panelP);
    expect(instance.addresses).toEqual([requested]);
    instance.run.state(selected("task-2"), bootAddress);
    expect(a.address.value).toBe(requested);
    instance.run.state(initial.value, requested);
    expect(a.state.value).toEqual(initial.value);
    scope.stop();
  });

  it("names the page in a message by the panel's own name", async () => {
    const panel = record("panel-p", "Scheduled tasks", panelP);
    const panels = new Map([["panel-p", panel]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    const scope = effectScope();
    const a = scope.run(() =>
      usePanelInstance(port.port("use-a"), { labels,
        label: (shown) => shown.kind === "registered" ? `Trial A · ${shown.panel.name}` : "",
        address: () => "/applications/app-a/a/schedules",
        initial: () => ({}),
      }),
    )!;
    await a.ready;
    // The page's label is built from the record's own name — never the page key, which is only the panel's key.
    expect(port.started("use-a").run.label()).toBe("Trial A · Scheduled tasks");
    scope.stop();
  });

  it("says what it could not start, instead of showing an empty page", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    // The panel's module is refused what it asked for as it started.
    port.codedFailure = new Error("GET /api/product-projections/projection-x failed: 403 Product use Grant required");
    const scope = effectScope();
    const a = scope.run(() =>
      usePanelInstance(port.port("use-a"), { labels, label: (source) => source.kind === "registered" ? source.panel.name : "", address: () => "/applications/app-a/a/schedules", initial: () => ({}) }),
    )!;
    await a.ready;
    // The failure is the page's word: nothing is drawn, and the reason is there to read.
    expect(a.direct.value).toBeNull();
    expect(a.error.value).toContain("403");
    scope.stop();
  });

  it("says what it could not read when the panel's record is refused", async () => {
    const scope = effectScope();
    const port = platform({ panels: new Map(), uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    port.panel = async () => {
      throw new Error("GET /api/product-panels/panel-p failed: 403");
    };
    const a = scope.run(() =>
      usePanelInstance(port.port("use-a"), { labels, label: (source) => source.kind === "registered" ? source.panel.name : "", address: () => "/applications/app-a/a/schedules", initial: () => ({}) }),
    )!;
    await a.ready;
    expect(a.error.value).toContain("panel-p failed: 403");
    scope.stop();
  });

  it("shows the state its address names", () => {
    const state = { selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-1" }, search: "overdue" };
    // Non-deepLink fields (`search`) are omitted from the URL when encoding with the manifest.
    const encoded = panelAddress("/a/schedules", state, panelP);
    expect(encoded).toBe("/a/schedules?selectedTask=task-1");
    expect(panelAddressState(encoded, panelP)).toEqual({
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-1" },
    });
    expect(panelAddressState(panelAddress("/a/schedules", { selectedTask: null }, panelP), panelP)).toEqual({});
    expect(panelAddressState("/a/schedules?state=not-json", panelP)).toEqual({});
    expect(panelAddressState("/a/schedules?unknown=1", panelP)).toEqual({});
  });

  it("normalizes single-type object string shorthands and drops invalid external state values without failing the panel", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    const initial = ref<Record<string, unknown>>({
      selectedTask: "nonexistent_acceptance_check",
      search: { bogus: 1 },
      ignoredUnknown: "abc",
    });
    const scope = effectScope();
    const a = scope.run(() =>
      usePanelInstance(port.port("use-a"), {
        labels,
        label: (source) => (source.kind === "registered" ? source.panel.name : ""),
        address: () => "/applications/app-a/a/schedules",
        initial: () => initial.value,
      }),
    )!;
    await a.ready;
    expect(a.error.value).toBe("");
    expect(a.direct.value).not.toBeNull();
    expect(port.started("use-a").run.initial).toEqual({
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "nonexistent_acceptance_check" },
    });
    expect(panelAddressState(a.address.value, panelP)).toEqual({
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "nonexistent_acceptance_check" },
    });
    scope.stop();
  });

  it("recovers a kept panel instance from a mount error once the requested address changes or it is reopened", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    port.codedFailure = new Error("Transient state error");
    const initial = ref<Record<string, unknown>>({ selectedTask: { className: SCHEDULED_TASK, primaryKey: "bad-1" } });
    const shown = ref(true);
    const scope = effectScope();
    const a = scope.run(() =>
      usePanelInstance(port.port("use-a"), {
        labels,
        label: (source) => (source.kind === "registered" ? source.panel.name : ""),
        address: () => "/applications/app-a/a/schedules",
        initial: () => initial.value,
        shown: () => shown.value,
      }),
    )!;
    await a.ready;
    expect(a.error.value).toContain("Transient state error");
    expect(a.direct.value).toBeNull();

    // Leave to another page, then return with a valid selection: the kept instance clears the error and mounts anew.
    shown.value = false;
    await nextTick();
    port.codedFailure = undefined;
    initial.value = { selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-2" } };
    shown.value = true;
    await vi.waitFor(() => {
      expect(a.error.value).toBe("");
      expect(a.direct.value).not.toBeNull();
    });
    expect(port.started("use-a").run.initial).toEqual({
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-2" },
    });
    scope.stop();
  });

  it("hands an operation's call to its instance, and each call its own answer", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    const scope = effectScope();
    const a = scope.run(() => usePanelInstance(port.port("use-a"), { labels, label: (source) => source.kind === "registered" ? source.panel.name : "", address: () => "/applications/app-a/a/schedules", initial: () => ({}) }))!;
    await a.ready;
    const [first, second] = [a.invoke("runTask.runNow"), a.invoke("task.clear")];
    await expect(first).resolves.toBe("answer of runTask.runNow");
    await expect(second).resolves.toBe("answer of task.clear");
    expect(port.started("use-a").invoked).toEqual(["runTask.runNow", "task.clear"]);
    scope.stop();
  });

  it("applies an external-only entry input without accepting it from or writing it to the URL", async () => {
    const manifest = definePanel({
      state: {
        term: { type: { kind: "scalar", type: "string" }, external: true },
        privateState: { type: { kind: "scalar", type: "string" } },
      },
      members: {},
    });
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", manifest)]]);
    const path = "/applications/app-a/a/schedules";
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", path)] });
    const term = ref("fall");
    const scope = effectScope();
    const view = scope.run(() => usePanelInstance(port.port("use-a"), {
      labels,
      label: () => "Scheduled tasks",
      address: () => path,
      initial: () => ({ term: "from-url" }),
      entryInputs: () => ({ term: term.value, privateState: "not exposed" }),
      wired: () => ["term"],
    }))!;
    await view.ready;
    const started = port.started("use-a");
    expect(started.run.initial).toEqual({ term: "fall" });
    expect(view.address.value).toBe(path);
    term.value = "spring";
    await nextTick();
    expect(started.statePatches).toEqual([{ term: "spring" }]);
    expect(view.address.value).toBe(path);
    scope.stop();
  });

  it("applies external-only entry inputs that arrive during mount and resets them when removed", async () => {
    const manifest = definePanel({
      state: {
        term: { type: { kind: "scalar", type: "string" }, external: true, default: "autumn" },
        campus: { type: { kind: "scalar", type: "string" }, external: true },
        untouched: { type: { kind: "scalar", type: "string" }, external: true },
      },
      members: {},
    });
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", manifest)]]);
    const path = "/applications/app-a/a/schedules";
    const basePort = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", path)] });
    let releaseMount!: () => void;
    const mountGate = new Promise<void>(resolve => { releaseMount = resolve; });
    let mountStarted!: () => void;
    const mountEntered = new Promise<void>(resolve => { mountStarted = resolve; });
    const rawPort = basePort.port("use-a");
    const gatedPort: PanelHostPort = {
      ...rawPort,
      coded: async (source, run, target) => {
        mountStarted();
        await mountGate;
        return rawPort.coded(source, run, target);
      },
    };
    const inputs = ref<Record<string, string>>({ campus: "north" });
    const scope = effectScope();
    const view = scope.run(() => usePanelInstance(gatedPort, {
      labels,
      label: () => "Scheduled tasks",
      address: () => path,
      initial: () => ({}),
      entryInputs: () => inputs.value,
      wired: () => ["term", "campus"],
    }))!;

    // Wait until adoptCoded has captured initial inputs and paused on port.coded(...):
    // `term` arrives mid-mount while `campus` disappears before mount finishes.
    await mountEntered;
    inputs.value = { term: "spring" };
    await nextTick();
    releaseMount();
    await view.ready;

    const started = basePort.started("use-a");
    expect(started.run.initial).toEqual({ campus: "north" });
    expect(started.statePatches).toEqual([{ term: "spring", campus: null }]);
    expect(view.address.value).toBe(path);

    // When `term` later disappears (e.g. frame read failed), restore its declared default without touching unrelated fields.
    inputs.value = {};
    await nextTick();
    expect(started.statePatches).toEqual([
      { term: "spring", campus: null },
      { term: "autumn" },
    ]);
    expect(started.stateCalls).toEqual([
      [{ term: "spring", campus: null }],
      [{ term: "autumn" }],
    ]);
    expect(view.address.value).toBe(path);
    scope.stop();
  });

  it("resets withdrawn external-only fields including personal fields to declared defaults with a plain setState patch", async () => {
    const manifest = definePanel({
      state: {
        term: { type: { kind: "scalar", type: "string" }, external: true, personal: true, default: "autumn" },
        campus: { type: { kind: "scalar", type: "string" }, external: true },
      },
      members: {},
    });
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", manifest)]]);
    const path = "/applications/app-a/a/schedules";
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", path)] });
    const inputs = ref<Record<string, string>>({});
    const scope = effectScope();
    const view = scope.run(() => usePanelInstance(port.port("use-a"), {
      labels,
      label: () => "Scheduled tasks",
      address: () => path,
      initial: () => ({}),
      entryInputs: () => inputs.value,
      wired: () => ["term", "campus"],
    }))!;
    await view.ready;

    inputs.value = { term: "spring", campus: "north" };
    await nextTick();
    inputs.value = {};
    await nextTick();

    const started = port.started("use-a");
    expect(started.stateCalls).toEqual([
      [{ term: "spring", campus: "north" }],
      [{ term: "autumn", campus: null }],
    ]);
    scope.stop();
  });

  it("applies non-deepLink declared public state on mount and in place without reloading or writing to the address", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    const scope = effectScope();
    const a = scope.run(() => usePanelInstance(port.port("use-a"), {
      labels,
      label: (source) => source.kind === "registered" ? source.panel.name : "",
      address: () => "/applications/app-a/a/schedules",
      initial: () => ({}),
      liveState: () => [{ search: "daily", selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-9" } }],
    }))!;
    await a.ready;
    const started = port.started("use-a");
    // Mount received BOTH deepLink and non-deepLink declared public state, while address keeps only deepLink.
    expect(started.run.initial).toEqual({
      search: "daily",
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-9" },
    });
    expect(a.address.value).toContain("selectedTask");
    expect(a.address.value).not.toContain("daily");

    // In-place live update of non-deepLink state does not remount and rejects undeclared/wrong-type fields.
    const mountedDirect = a.direct.value;
    a.applyState({ search: "hourly" });
    expect(a.direct.value).toBe(mountedDirect);
    expect(started.statePatches).toEqual([{ search: "hourly" }]);
    expect(() => a.validateState({ undeclared: "x" })).toThrow(/no declared public field/);
    expect(() => a.validateState({ search: 42 })).toThrow(/Invalid value for state 'search': expected a string/);
    a.applyState({ undeclared: "x", search: 42 });
    expect(started.statePatches).toEqual([{ search: "hourly" }]);
    scope.stop();
  });

  it("normalizes flat external object state, rejects an invalid pre-mount patch without poisoning the page, and accepts a later valid patch", async () => {
    const objectStatePanel = definePanel({
      state: {
        selectedClass: { type: { kind: "object", objectType: "platform:ObjectType" }, deepLink: true },
        chosen: { type: { kind: "object-union", objectTypes: ["platform:ObjectType", "platform:Action"] }, deepLink: true },
      },
      members: {},
    });
    const panels = new Map([["panel-objects", record("panel-objects", "Objects", objectStatePanel)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "objects", "panel-objects", "/a/objects")] });
    const scope = effectScope();
    const a = scope.run(() => usePanelInstance(port.port("use-a"), {
      labels,
      label: () => "Objects",
      address: () => "/applications/app-a/a/objects",
      initial: () => ({}),
      liveState: () => [{ selectedClass: "platform:ObjectType~celestial_body", chosen: "badly-formed" }],
    }))!;
    await a.ready;

    // The whole invalid patch is dropped, but the page still mounts and reports ready.
    expect(a.displayLoad.value).toEqual({ status: "ready" });
    const started = port.started("use-a");
    expect(started.run.initial).toEqual({});
    expect(started.statePatches).toEqual([]);
    expect(() => a.validateState({ selectedClass: "platform:ObjectType~celestial_body", chosen: "badly-formed" }))
      .toThrow(/Invalid value for state 'chosen': expected an object reference/);

    // A later valid patch uses the same mounted instance and normalizes both external string forms.
    const mountedDirect = a.direct.value;
    a.applyState({ selectedClass: "celestial_body", chosen: "platform:Action~act-1" });
    expect(a.direct.value).toBe(mountedDirect);
    expect(started.statePatches).toEqual([{
      selectedClass: { className: "platform:ObjectType", primaryKey: "celestial_body" },
      chosen: { className: "platform:Action", primaryKey: "act-1" },
    }]);
    scope.stop();
  });

  it("keeps pre-mount live patches atomic in order so a bad package cannot discard a later valid package", async () => {
    const objectStatePanel = definePanel({
      state: {
        selectedClass: { type: { kind: "object", objectType: "platform:ObjectType" }, deepLink: true },
        chosen: { type: { kind: "object-union", objectTypes: ["platform:ObjectType", "platform:Action"] }, deepLink: true },
      },
      members: {},
    });
    const panels = new Map([["panel-objects", record("panel-objects", "Objects", objectStatePanel)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "objects", "panel-objects", "/a/objects")] });
    const scope = effectScope();
    const a = scope.run(() => usePanelInstance(port.port("use-a"), {
      labels,
      label: () => "Objects",
      address: () => "/applications/app-a/a/objects",
      initial: () => ({}),
    }))!;

    a.applyState({ chosen: "badly-formed" });
    a.applyState({ selectedClass: "celestial_body" });
    await a.ready;

    expect(port.started("use-a").run.initial).toEqual({
      selectedClass: { className: "platform:ObjectType", primaryKey: "celestial_body" },
    });
    expect(a.displayLoad.value).toEqual({ status: "ready" });
    scope.stop();
  });

  it("resolves a parent-scoped live patch against the target address consistently", async () => {
    const dashboardPanel = definePanel({
      state: {
        dashboardId: { type: { kind: "object", objectType: "platform:Dashboard" }, deepLink: true },
        cardId: { type: { kind: "object", objectType: "platform:DashboardCard" }, deepLink: true },
      },
      members: {},
    });
    const panels = new Map([["panel-dashboard", record("panel-dashboard", "Dashboard", dashboardPanel)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "dashboard", "panel-dashboard", "/a/dashboard")] });
    const checkedPatches: Record<string, unknown>[] = [];
    const basePort = port.port("use-a");
    const wrappedPort: PanelHostPort = {
      ...basePort,
      async coded(source, run, target) {
        const mount = await basePort.coded(source, run, target);
        return {
          ...mount,
          async checkAgentStateChange(patch) {
            checkedPatches.push({ ...patch });
            return { ok: true as const };
          },
        };
      },
    };
    const currentAddress = "/applications/app-a/a/dashboard?dashboardId=dash-1&cardId=card-1";
    const scope = effectScope();
    const a = scope.run(() => usePanelInstance(wrappedPort, {
      labels,
      label: () => "Dashboard",
      address: () => currentAddress,
      initial: () => panelAddressState(currentAddress, dashboardPanel),
    }))!;
    await a.ready;

    const targetAddress = "/applications/app-a/a/dashboard?dashboardId=dash-2";
    const normalized = a.validateState({ cardId: "card-2" }, targetAddress);
    expect(normalized).toEqual({
      cardId: { className: "platform:DashboardCard", primaryKey: "dash-2/card-2" },
    });

    port.started("use-a").run.dirty(true);
    const written = a.presentationAddress(targetAddress, normalized);
    expect(written).toContain("dashboardId=dash-2");
    expect(written).toContain("cardId=card-2");
    expect(written).not.toContain("dash-1%2Fcard-2");

    await expect(a.guardAgentPresentation({ address: targetAddress, state: normalized })).resolves.toEqual({ ok: true });
    expect(checkedPatches).toHaveLength(1);
    expect(checkedPatches[0]).toMatchObject({
      dashboardId: { className: "platform:Dashboard", primaryKey: "dash-2" },
      cardId: { className: "platform:DashboardCard", primaryKey: "dash-2/card-2" },
    });

    const rawPatch = { cardId: "card-2" };
    expect(a.presentationAddress(targetAddress, rawPatch)).toBe(written);
    await expect(a.guardAgentPresentation({ address: targetAddress, state: rawPatch })).resolves.toEqual({ ok: true });
    expect(checkedPatches[1]).toEqual(checkedPatches[0]);
    scope.stop();
  });

  it("forwards live fillForm and executeAction calls to the mounted direct panel and reports not-ready before mount", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const fillCalls: unknown[] = [];
    const actionCalls: unknown[] = [];
    const basePort = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] }).port("use-a");
    const wrappedPort: PanelHostPort = {
      ...basePort,
      async coded(source, run, target) {
        const mount = await basePort.coded(source, run, target);
        return {
          ...mount,
          async fillForm(request) {
            fillCalls.push(request);
            return { ok: true, member: request.member ?? "taskForm", filledFields: Object.keys(request.values) };
          },
          async executeAction(request) {
            actionCalls.push(request);
            return { ok: true, kind: "executed", operation: request.operation };
          },
        };
      },
    };
    const scope = effectScope();
    const a = scope.run(() => usePanelInstance(wrappedPort, {
      labels,
      label: (source) => source.kind === "registered" ? source.panel.name : "",
      address: () => "/applications/app-a/a/schedules",
      initial: () => ({}),
    }))!;
    const agentRun = { sessionId: "s1", runId: "r1", toolCallId: "t1" };
    const [beforeFill, beforeAction] = [
      a.fillForm({ member: "taskForm", values: { name: "Nightly" } }),
      a.executeAction({ operation: "taskForm.save", agentRun }),
    ];
    await expect(beforeFill).resolves.toMatchObject({
      ok: false,
      reason: "form_not_ready",
      member: "taskForm",
    });
    await expect(beforeAction).resolves.toMatchObject({
      ok: false,
      reason: "action_not_ready",
      operation: "taskForm.save",
    });

    await a.ready;
    await expect(a.fillForm({ member: "taskForm", values: { name: "Nightly" } })).resolves.toEqual({
      ok: true,
      member: "taskForm",
      filledFields: ["name"],
    });
    await expect(a.executeAction({ operation: "taskForm.save", agentRun })).resolves.toEqual({
      ok: true,
      kind: "executed",
      operation: "taskForm.save",
    });
    expect(fillCalls).toEqual([{ member: "taskForm", values: { name: "Nightly" } }]);
    expect(actionCalls).toEqual([{ operation: "taskForm.save", agentRun }]);
    scope.stop();
  });

  it("emits surface-ready(false) on mount and surface-ready(true) once a direct surface mounts without an admitted gate", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    let releaseSource!: () => void;
    const sourceGate = new Promise<void>((resolve) => { releaseSource = resolve; });
    const basePort = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] }).port("use-a");
    const port: PanelHostPort = {
      ...basePort,
      async source() {
        await sourceGate;
        return basePort.source();
      },
    };
    const wrapper = mount(PanelHost, {
      props: {
        port,
        labels,
        language: { locale: "en", fallback: "en" },
        address: "/applications/app-a/a/schedules",
      },
    });
    expect(wrapper.emitted("surface-ready")).toEqual([[false]]);

    releaseSource();
    await flushPromises();
    expect(wrapper.emitted("surface-ready")).toEqual([[false], [true]]);
    expect(wrapper.find(".panel-host-direct").exists()).toBe(true);
    expect((wrapper.get(".panel-host-direct").element as HTMLElement).style.display).toBe("");
    wrapper.unmount();
  });

  it("does not overwrite panel-reported state when parent re-renders with a fresh equal initial object", async () => {
    const panels = new Map([["panel-p", record("panel-p", "Scheduled tasks", panelP)]]);
    const port = platform({ panels, uses: [useRelation("use-a", "schedules", "panel-p", "/a/schedules")] });
    const basePort = port.port("use-a");
    const pushedAddresses: string[] = [];
    const wrappedPort: typeof basePort = {
      ...basePort,
      async coded(source, run, target) {
        const mount = await basePort.coded(source, run, target);
        return {
          ...mount,
          address(next) {
            pushedAddresses.push(next);
            mount.address(next);
          },
        };
      },
    };
    const initial = ref<Record<string, unknown>>({});
    const scope = effectScope();
    const a = scope.run(() =>
      usePanelInstance(wrappedPort, {
        labels,
        label: (source) => (source.kind === "registered" ? source.panel.name : ""),
        address: () => "/applications/app-a/a/schedules",
        initial: () => initial.value,
      }),
    )!;
    await a.ready;
    const started = port.started("use-a");
    pushedAddresses.length = 0;

    // Panel reports a new selection (e.g. clicking a row in ObjectList beside a conversation).
    started.run.state(
      { selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-1" } },
      "/applications/app-a/a/schedules",
    );
    expect(panelAddressState(a.address.value, panelP)).toEqual({
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-1" },
    });

    // Parent re-renders before `@display-address` has echoed back, handing down a fresh `{}` reference.
    initial.value = {};
    await nextTick();

    expect(pushedAddresses).toEqual([]);
    expect(panelAddressState(a.address.value, panelP)).toEqual({
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-1" },
    });

    // A genuine external state change still pushes the new address down to the instance.
    initial.value = { selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-2" } };
    await nextTick();

    expect(pushedAddresses).toHaveLength(1);
    expect(panelAddressState(pushedAddresses[0]!, panelP)).toEqual({
      selectedTask: { className: SCHEDULED_TASK, primaryKey: "task-2" },
    });
    scope.stop();
  });

  it("prepares assets before template compilation and stylesheet adoption, and disposes blob URLs on unmount or failure", async () => {
    const mediaPanel = {
      ...record("panel-media", "Media", panelP),
      content: {
        html: `<div id="app"><img src="app-asset:assets/hero.png" /></div><style>.hero { background: url("app-asset:assets/hero.png"); }</style>`,
        style: `.extra { background: url("app-asset:assets/bg.png"); }`,
        module: `import {mountPanel} from "@ontomato/sdk/panel";`,
      },
    };
    const panels = new Map([["panel-media", mediaPanel]]);
    const port = platform({ panels, uses: [useRelation("use-media", "media", "panel-media", "/a/media")] });
    const basePort = port.port("use-media");
    const disposed = vi.fn();
    let seenTemplate = "";
    const wrappedPort: typeof basePort = {
      ...basePort,
      async prepareAssets(source) {
        return {
          html: source.panel.content.html.replaceAll("app-asset:assets/hero.png", "blob:https://host/hero"),
          style: source.panel.content.style?.replaceAll("app-asset:assets/bg.png", "blob:https://host/bg"),
          dispose: disposed,
        };
      },
      async coded(source, run, target) {
        seenTemplate = target.template;
        return basePort.coded(source, run, target);
      },
    };

    const scope = effectScope();
    const instance = scope.run(() =>
      usePanelInstance(wrappedPort, {
        labels,
        label: () => "Media",
        address: () => "/applications/app-a/a/media",
        initial: () => ({}),
      }),
    )!;
    await instance.ready;

    expect(seenTemplate).toContain("blob:https://host/hero");
    expect(seenTemplate).not.toContain("app-asset:");
    const adoptedCss = document.adoptedStyleSheets
      .flatMap(sheet => Array.from(sheet.cssRules, rule => rule.cssText))
      .join("\n");
    expect(adoptedCss).toContain("blob:https://host/hero");
    expect(adoptedCss).toContain("blob:https://host/bg");
    expect(disposed).not.toHaveBeenCalled();

    scope.stop();
    expect(disposed).toHaveBeenCalledTimes(1);

    // Also verifies disposal when mount fails after prepareAssets.
    const failedDispose = vi.fn();
    const failingScope = effectScope();
    const failingInstance = failingScope.run(() =>
      usePanelInstance({
        ...basePort,
        async prepareAssets(source) {
          return { html: source.panel.content.html, dispose: failedDispose };
        },
        async coded() {
          throw new Error("module crashed");
        },
      }, {
        labels,
        label: () => "Media",
        address: () => "/applications/app-a/a/media",
        initial: () => ({}),
      }),
    )!;
    await failingInstance.ready;
    expect(failedDispose).toHaveBeenCalledTimes(1);
    failingScope.stop();

    // Also verifies immediate disposal when adoptStyle() throws before entering port.coded().
    const styleThrowDispose = vi.fn();
    const styleThrowCodedSpy = vi.fn();
    const replaceSpy = vi.spyOn(CSSStyleSheet.prototype, "replaceSync").mockImplementationOnce(() => {
      throw new Error("stylesheet compilation failed");
    });
    const styleThrowScope = effectScope();
    try {
      const styleThrowInstance = styleThrowScope.run(() =>
        usePanelInstance({
          ...basePort,
          async prepareAssets(source) {
            return { html: source.panel.content.html, style: ".hero { color: red; }", dispose: styleThrowDispose };
          },
          coded: styleThrowCodedSpy,
        }, {
          labels,
          label: () => "Media",
          address: () => "/applications/app-a/a/media",
          initial: () => ({}),
        }),
      )!;
      await styleThrowInstance.ready;
      expect(styleThrowDispose).toHaveBeenCalledTimes(1);
      expect(styleThrowCodedSpy).not.toHaveBeenCalled();
    } finally {
      replaceSpy.mockRestore();
      styleThrowScope.stop();
    }
  });

  it("remounts an open panel and replaces/clears applicationAssets on asset digest rollback or removal without HTML changes", async () => {
    const digestV2 = "2".repeat(64);
    const digestV1 = "1".repeat(64);
    const mediaPanel = {
      ...record("panel-media", "Media", panelP),
      content: {
        html: `<div id="app"><img src="app-asset:assets/hero.png" /></div>`,
        module: `import {mountPanel} from "@ontomato/sdk/panel";`,
      },
    };
    const panels = new Map([["panel-media", mediaPanel]]);
    const stand = platform({ panels, uses: [useRelation("use-media", "media", "panel-media", "/a/media")] });
    const basePort = stand.port("use-media");
    let currentAssets: Record<string, { digest: string; mime: "image/png"; size: number }> | undefined = {
      "assets/hero.png": { digest: digestV2, mime: "image/png", size: 12 },
    };
    const preparedDigests: Array<string | undefined> = [];
    const disposedDigests: Array<string | undefined> = [];
    const shown = ref(true);

    const port: PanelHostPort = {
      ...basePort,
      async source() {
        const base = await basePort.source();
        return { ...base, ...(currentAssets ? { applicationAssets: currentAssets } : {}) };
      },
      async panel(panelId) {
        const base = await basePort.panel(panelId);
        return { ...base, ...(currentAssets ? { applicationAssets: currentAssets } : {}) };
      },
      async applicationAssets() {
        return currentAssets;
      },
      async prepareAssets(source) {
        const digest = source.applicationAssets?.["assets/hero.png"]?.digest;
        preparedDigests.push(digest);
        return {
          html: source.panel.content.html.replaceAll("app-asset:assets/hero.png", `blob:https://host/${digest ?? "none"}`),
          dispose() {
            disposedDigests.push(digest);
          },
        };
      },
    };

    const scope = effectScope();
    const instance = scope.run(() =>
      usePanelInstance(port, {
        labels,
        label: () => "Media",
        address: () => "/applications/app-a/a/media",
        initial: () => ({}),
        shown: () => shown.value,
      }),
    )!;
    await instance.ready;
    expect(preparedDigests).toEqual([digestV2]);
    expect(disposedDigests).toEqual([]);

    // 1. Asset-only rollback (HTML and panel.revision unchanged) detected on reopen: disposes v2 and mounts v1.
    currentAssets = { "assets/hero.png": { digest: digestV1, mime: "image/png", size: 10 } };
    shown.value = false;
    await nextTick();
    shown.value = true;
    await flushPromises();
    expect(preparedDigests).toEqual([digestV2, digestV1]);
    expect(disposedDigests).toEqual([digestV2]);
    expect(instance.source.value?.applicationAssets).toEqual(currentAssets);

    // 2. Revision move where assets are removed: old manifest must NOT be retained on next source.
    currentAssets = undefined;
    panels.set("panel-media", { ...mediaPanel, revision: 2 });
    stand.changed({ kind: "panel", id: "panel-media", revision: 2 });
    await flushPromises();
    expect(preparedDigests).toEqual([digestV2, digestV1, undefined]);
    expect(disposedDigests).toEqual([digestV2, digestV1]);
    expect(instance.source.value?.applicationAssets).toBeUndefined();

    scope.stop();
    expect(disposedDigests).toEqual([digestV2, digestV1, undefined]);
  });
});
