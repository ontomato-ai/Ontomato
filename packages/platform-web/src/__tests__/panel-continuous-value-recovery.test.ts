import { flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import { panelModuleFor, type DirectPanelMount, type PanelMemberReadRequest } from "@ontomato/apps-sdk/direct";
import { AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import type { ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import type { PanelMemberLiveReadRequest, PanelObserveHandlers } from "../../../apps-sdk/src/panel/direct";
import en from "../../../workbench-ui/src/locales/en";
import { loadDomainComponent } from "../domain-component";

const first = "22222222-2222-4222-8222-222222222221";
const second = "22222222-2222-4222-8222-222222222222";
const runId = "22222222-2222-4222-8222-222222222223";
const componentId = "domain-component:22222222-2222-4222-8222-222222222224";
const date = "2026-11-30T00:00:00.000Z";
const target = { kind: "object", objectType: AGENT_SESSION } as const;
const selected = (primaryKey: string) => ({ className: AGENT_SESSION, primaryKey });
const ready = (sessionId: string, pending = false): ProductPanelReadResponse => ({
  status: "ready", value: { sessionId, tasks: [], preparationFailures: [], queuedRuns: pending ? [{ runId, inputIds: [] }] : [] },
});

async function mountValueDatum(hasObserve = true) {
  const projection: ProductProjection = {
    id: "22222222-2222-4222-8222-222222222225", componentId, name: "Task status", description: "",
    domainId: "fixture", ownerId: "author", visibility: "domain", revision: 1, editable: false, createdAt: date, updatedAt: date,
    inputs: { sessionTarget: target }, outputs: {}, config: {}, operations: {},
    data: { taskSnapshot: { source: { object: { input: "sessionTarget" } }, read: "taskSnapshot", params: {} } },
  };
  const element = document.createElement("div");
  document.body.append(element);
  let mount!: DirectPanelMount;
  let readFailure = false;
  const reads: PanelMemberReadRequest[] = [];
  const observations: { request: PanelMemberLiveReadRequest; handlers: PanelObserveHandlers; stopped: boolean }[] = [];
  const sdk = panelModuleFor({
    element, template: '<projection slot="tasks" />',
    manifest: {
      state: { session: { type: target, personal: false, deepLink: false, external: false } },
      members: { tasks: { target: { projectionId: projection.id }, inputs: { sessionTarget: { state: "session" } } } },
    },
    run: {
      pageKey: "task-value", url: () => "/task-value", label: () => "Tasks", initial: { session: selected(first) },
      state() {}, context() {}, operations() {}, dirty() {}, failed(error) { throw error; },
    },
    mounted(value) { mount = value; },
    install(app) { app.use(createI18n({ legacy: false, locale: "en", messages: { en } })); },
    loadDomainComponent,
    readProjection: async () => ({
      projection,
      domainComponent: {
        domainId: "fixture", componentId, revision: 1,
        source: {
          template: `<section>
            <output class="current">{{ datum.status }}|{{ datum.value?.sessionId ?? datum.previous?.value.sessionId ?? '' }}|{{ datum.value?.queuedRuns.length ?? datum.previous?.value.queuedRuns.length ?? '' }}</output>
            <output class="once">{{ once }}</output>
            <button class="retry" v-if="datum.retry" @click="datum.retry()">Retry tasks</button>
            <button class="read" @click="readOnce">Read once</button>
          </section>`,
          module: `
            import { ref } from "vue";
            import { useMemberData, useMemberRead } from "@ontomato/sdk/panel";
            export default {
              setup() {
                const datum = useMemberData("taskSnapshot");
                const read = useMemberRead("taskSnapshot");
                const once = ref(null);
                return { datum, once, async readOnce() { once.value = (await read({})).status; } };
              }
            };
          `,
        },
      },
    }),
    read: async (request) => {
      reads.push(request);
      if (readFailure) throw new TypeError("Failed to fetch");
      if (request.operations) return { status: "ready", value: {} };
      return ready((request.inputs.sessionTarget as ReturnType<typeof selected>).primaryKey);
    },
    ...(hasObserve && { observe(request, handlers) {
      const observation = { request, handlers, stopped: false };
      observations.push(observation);
      return () => { observation.stopped = true; };
    } }),
    requests: { request() { throw new Error("Unexpected request"); } },
    confirmOperation() { throw new Error("Unexpected operation"); },
    expandPageComposer: () => false, async navigate() {}, nested() { throw new Error("Unexpected nested read"); },
    use: { applicationId: "fixture", useId: "task-value" }, messages: {}, locale: ref("en"), defaultLocale: "en",
  });
  await sdk.mountPanel({});
  await vi.waitFor(() => {
    expect(element.querySelector(".current")).not.toBeNull();
    if (hasObserve) expect(observations).toHaveLength(1);
  });
  return {
    mount, reads: () => reads.filter(read => read.dataName === "taskSnapshot"), observations,
    failShortReads: () => { readFailure = true; },
    text: (selector = ".current") => element.querySelector(selector)!.textContent,
    click(selector: string) { element.querySelector<HTMLButtonElement>(selector)!.click(); return flushPromises(); },
    dispose() { mount.dispose(); element.remove(); },
  };
}

it("keeps the latest continuous value while idle even when a short read fails", async () => {
  const fixture = await mountValueDatum();
  try {
    const [observation] = fixture.observations;
    observation!.handlers.value!(ready(first, true));
    await flushPromises();
    expect(fixture.text()).toBe(`ready|${first}|1`);
    fixture.failShortReads();
    fixture.mount.refresh(null);
    await fixture.click(".read");
    expect(fixture.text(".once")).toBe("error");
    expect(fixture.text()).toBe(`ready|${first}|1`);
    expect(fixture.reads()).toHaveLength(1);
    expect(fixture.observations).toHaveLength(1);
  } finally { fixture.dispose(); }
});

it("reopens the continuous task value through its own retry after an ordinary terminal error", async () => {
  const fixture = await mountValueDatum();
  try {
    const [observation] = fixture.observations;
    observation!.handlers.value!(ready(first, true));
    observation!.handlers.end({ status: "error", message: "Task source closed" });
    await flushPromises();
    expect(fixture.text()).toBe(`error|${first}|1`);
    expect(observation!.stopped).toBe(true);
    await fixture.click(".read");
    expect(fixture.text(".once")).toBe("ready");
    expect(fixture.text()).toBe(`error|${first}|1`);
    expect(fixture.observations).toHaveLength(1);
    await fixture.click(".retry");
    expect(fixture.observations).toHaveLength(2);
    expect(fixture.text()).toBe(`loading|${first}|1`);
    const resumed = fixture.observations[1]!;
    expect(resumed.request.inputs.sessionTarget).toEqual(selected(first));
    resumed.handlers.value!(ready(first));
    await flushPromises();
    expect(fixture.text()).toBe(`ready|${first}|0`);
    expect(fixture.reads()).toHaveLength(1);
  } finally { fixture.dispose(); }
});

it("clears forbidden task data and ignores the old observation after changing sessions", async () => {
  const fixture = await mountValueDatum();
  try {
    const [observation] = fixture.observations;
    observation!.handlers.value!(ready(first, true));
    observation!.handlers.end({ status: "forbidden", reason: "Task access revoked" });
    fixture.mount.refresh(null);
    fixture.mount.activate(false);
    fixture.mount.activate(true);
    await flushPromises();
    expect(fixture.text()).toBe("forbidden||");
    expect(fixture.observations).toHaveLength(1);
    expect(fixture.reads()).toHaveLength(0);
    fixture.mount.setState?.({ session: selected(second) });
    await flushPromises();
    expect(fixture.text()).toBe("loading||");
    const replacement = fixture.observations[1]!;
    expect(replacement.request.inputs.sessionTarget).toEqual(selected(second));
    observation!.handlers.value!(ready(first, true));
    observation!.handlers.end({ status: "forbidden", reason: "Old observation" });
    await flushPromises();
    expect(fixture.text()).toBe("loading||");
    replacement.handlers.value!(ready(second));
    await flushPromises();
    expect(fixture.text()).toBe(`ready|${second}|0`);
  } finally { fixture.dispose(); }
});

it("uses one-shot task snapshots when the host supplies no continuous read port", async () => {
  const fixture = await mountValueDatum(false);
  try {
    expect(fixture.text()).toBe(`ready|${first}|0`);
    expect(fixture.reads()).toHaveLength(1);
    expect(fixture.observations).toEqual([]);
  } finally { fixture.dispose(); }
});
