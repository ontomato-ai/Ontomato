import { ref } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import { agentSessionHistoryValueSchema, agentSessionReplyItemSchema, type AgentSessionPublicEvent } from "@ontomato/contracts/agent-session-read-values";
import { AGENT_SESSION, ANSWER_AGENT_SESSION, CANCEL_AGENT_SESSION, SEND_AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import type { ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import type { AppBridgeConfirmPanelOperationResult } from "@ontomato/contracts/app-bridge";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import { panelModuleFor, type DirectPanelMount, type PanelMemberReadRequest } from "@ontomato/apps-sdk/direct";
import type { PanelMemberLiveReadRequest, PanelObserveHandlers } from "../../../apps-sdk/src/panel/direct";
import en from "../../../workbench-ui/src/locales/en";
import { loadDomainComponent } from "../domain-component";
import guide from "../../../../agent-skills/ontomato-app-builder/references/panel-authoring/recipes/conversation-workbench.md?raw";

it("offers the same member SDK to an authored component without exposing the panel host", async () => {
  const component = await loadDomainComponent({
    domainId: "author-fixture", componentId: "domain-component:member-sdk", revision: 1,
    source: { template: "<output />", module: `
      import * as panel from "@ontomato/sdk/panel";
      export default { name: Object.keys(panel).sort().join(",") };
    ` },
  });
  const names = (component as { name: string }).name.split(",");
  expect(names).toEqual(expect.arrayContaining(["observeMemberData", "useMemberRead", "useMemberOperations", "useMemberOperation"]));
  expect(names).not.toContain("usePanelContext");
  expect(names).not.toContain("usePanelOperation");
  expect(names).not.toContain("mountPanel");
});

it("loads the published custom conversation component example with the domain SDK", async () => {
  const section = guide.split("## Custom conversation presentation\n")[1]!;
  const module = section.split("```js\n")[1]!.split("\n```")[0]!;
  const component = await loadDomainComponent({
    domainId: "author-fixture", componentId: "domain-component:published-conversation-example", revision: 1,
    source: { template: "<output />", module },
  });
  expect(component).toHaveProperty("setup", expect.any(Function));
});

it("reads and writes only the bound member and passes the history seed unchanged", async () => {
  const date = "2026-11-30T00:00:00.000Z";
  const id = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
  const left = id(1), right = id(2), runId = id(3), streamId = id(4), questionId = id(5), messageId = id(6);
  const replacement = id(10);
  const componentId = `domain-component:${id(7)}`;
  const seed = "owner-opaque-start";
  const objectInput = { kind: "object", objectType: AGENT_SESSION } as const;
  const selected = (primaryKey: string) => ({ className: AGENT_SESSION, primaryKey });
  const datum = (read: string) => ({ source: { object: { input: "sessionTarget" } }, read, params: {} });
  const operationIds = { send: SEND_AGENT_SESSION, answer: ANSWER_AGENT_SESSION, cancel: CANCEL_AGENT_SESSION,
    batch: SEND_AGENT_SESSION, targetless: SEND_AGENT_SESSION, draft: SEND_AGENT_SESSION, denied: SEND_AGENT_SESSION,
    upload: SEND_AGENT_SESSION };
  const projection: ProductProjection = {
    id: id(8), domainId: "author-fixture", ownerId: "author", createdAt: date, updatedAt: date,
    editable: false, visibility: "domain", revision: 1, name: "Author conversation", description: "Fixture", componentId,
    inputs: { sessionTarget: objectInput }, outputs: {}, config: {},
    data: { history: datum("history"), reply: datum("reply") },
    operations: Object.fromEntries(Object.entries(operationIds).map(([name, reference]) =>
      [name, { operation: { kind: "PlatformOperation" as const, id: reference }, target: { input: "sessionTarget" } }])),
  };
  const history = (sessionId: string) => agentSessionHistoryValueSchema.parse({
    session: { id: sessionId, agentId: id(9), applicationId: "agents", title: "Author conversation",
      createdAt: date, updatedAt: date, latestRun: { id: runId, status: "running", stopReason: null } },
    messages: [], pendingQuestions: [], runs: [],
    latestRun: {
      cursor: { runId, streamId, seq: 1 },
      run: { id: runId, status: "running", stopReason: null, errorMessage: null,
        answerMessageId: null, workspaceCommit: null, createdAt: date, finishedAt: null, process: [] },
      messages: [], pendingQuestions: [], pendingMessages: [], artifacts: [],
    },
    replyPosition: seed,
    page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:0`, messageSeq: 0 },
  });
  const runtime = {
    domainId: "author-fixture", componentId, revision: 1,
    source: {
      template: `<section :data-state="sendState.status">
        <button class="follow" @click="follow">Read</button>
        <button class="send" @click="send">Send</button>
        <button class="answer" @click="answer">Answer</button>
        <button class="cancel" @click="cancel">Cancel</button>
        <button class="missing" @click="missing">Missing</button>
        <button class="check-scope" @click="checkScope">Check scope</button>
        <button class="check-send" @click="checkSend">Check send</button>
        <output>{{ transcript }}</output><pre>{{ receipt }}</pre>
      </section>`,
      module: `
        import { effectScope, ref } from "vue";
        import { useMemberRead, observeMemberData, useMemberOperation } from "@ontomato/sdk/panel";
        import { createAgentSessionReadState } from "@ontomato/sdk/chat";
        export default {
          setup() {
            const read = useMemberRead("history");
            const observeReply = observeMemberData("reply");
            const send = useMemberOperation("send");
            const answer = useMemberOperation("answer");
            const cancel = useMemberOperation("cancel");
            const missing = useMemberOperation("notRegistered");
            const scopeChecks = Object.fromEntries(["batch", "targetless", "draft", "denied", "upload"]
              .map(name => [name, useMemberOperation(name)]));
            const receipt = ref(null);
            const transcript = ref("");
            const scope = effectScope();
            async function follow() {
              const { value } = await read({});
              const reader = createAgentSessionReadState(value.latestRun, value.messages);
              scope.run(() => observeReply(items => {
                for (const item of items) reader.apply(item);
                transcript.value = reader.value.pendingMessages[0]?.message.content[0].text ?? "";
              }, { fixedParams: { position: value.replyPosition } }));
            }
            return {
              follow, receipt, transcript, sendState: send.state,
              send: async () => { receipt.value = await send.run({ message: "Hello", target: { primaryKey: "${right}" } }); },
              answer: async () => { receipt.value = await answer.run({ message: "Square", replyTo: "${questionId}", selectedOption: 1 }); },
              cancel: async () => { receipt.value = await cancel.run({ runId: "${runId}" }); },
              missing: async () => {
                try { await missing.run({}); }
                catch (error) { receipt.value = error.message; }
              },
              checkScope: async () => {
                const results = {};
                for (const [name, handle] of Object.entries(scopeChecks)) {
                  const described = handle.state.value.value?.unavailable?.reason;
                  try { await handle.run({ message: "Out of scope", file: "file-fixture" }); }
                  catch (error) { results[name] = { described, refused: error.message }; }
                }
                receipt.value = results;
              },
              checkSend: async () => {
                const state = send.state.value;
                const described = state.value?.unavailable?.reason ?? state.status;
                try { await send.run({ message: "Out of scope" }); receipt.value = { described, accepted: true }; }
                catch (error) { receipt.value = { described, refused: error.message }; }
              },
            };
          }
        };
      `,
    },
  };
  const operations = Object.fromEntries(Object.entries(operationIds).map(([name, handlerRef]): [string, RuntimeJsonValue] => {
    const properties: Record<string, RuntimeJsonValue> = name === "cancel" ? { runId: { type: "string" } } : {
      message: { type: "string" }, ...(name === "answer" && { replyTo: { type: "string" }, selectedOption: { type: "integer" } }),
    };
    return [name, {
      kind: "action", effect: "write", batch: name === "batch" || name === "denied", handlerRef, label: name,
      target: name === "targetless" ? { source: "none" } : { source: "input", input: "sessionTarget" },
      ...(name === "denied" && { unavailable: { reason: "Owner refused this operation" } }),
      ...(name === "upload" && { upload: { input: "file", accept: "any", maxBytes: 1024 } }),
      inputSchema: { type: "object", properties }, resultSchema: { type: "object" },
    }];
  }));
  type Call = { applicationId: string; useId: string; operationId: string; call: { target: object; input: object } };
  const calls = new Map<string, Call>();
  let confirmFirstSend!: () => void;
  const firstSend = new Promise<void>(resolve => { confirmFirstSend = resolve; });
  let describeReplacement!: () => void;
  const replacementDescription = new Promise<void>(resolve => { describeReplacement = resolve; });
  const reads: PanelMemberReadRequest[] = [];
  const observations: { request: PanelMemberLiveReadRequest; handlers: PanelObserveHandlers }[] = [];
  const element = document.createElement("div");
  document.body.append(element);
  let mounted: DirectPanelMount | undefined;
  const sdk = panelModuleFor({
    element,
    template: '<projection slot="left"></projection><projection slot="right"></projection><projection slot="checked"></projection>',
    manifest: { state: {
      left: { type: objectInput, personal: false, deepLink: false, external: false },
      right: { type: objectInput, personal: false, deepLink: false, external: false },
      checked: { type: { kind: "list", items: objectInput }, personal: false, deepLink: false, external: false },
    }, members: {
      left: { target: { projectionId: projection.id }, inputs: { sessionTarget: { state: "left" } } },
      right: { target: { projectionId: projection.id }, inputs: { sessionTarget: { state: "right" } },
        operationDrafts: { draft: { slot: "right" } } },
      checked: { target: { projectionId: projection.id }, inputs: { sessionTarget: { state: "checked" } } },
    } },
    run: { pageKey: "member-sdk", url: () => "/member-sdk", label: () => "Member SDK",
      initial: { left: selected(left), right: selected(right), checked: [selected(left), selected(right)] },
      state: () => {}, context: () => {}, operations: () => {}, dirty: () => {}, failed: error => { throw error; } },
    mounted: mount => { mounted = mount; },
    install(app) { app.use(createI18n({ legacy: false, locale: "en", messages: { en } })); },
    readProjection: async () => ({ projection, domainComponent: runtime }),
    loadDomainComponent,
    requests: { request: async (path, init) => {
      expect(path).toBe("/panel-operations/intents");
      const call = JSON.parse(String(init?.body)) as Call;
      const intentId = id(20 + calls.size);
      calls.set(intentId, call);
      return Response.json({ intentId, operationId: call.operationId, label: "Confirm write",
        confirmation: { kind: "impact", impact: { summary: "Confirm write", total: 1, objects: [] } } });
    } },
    confirmOperation: async ({ intentId }): Promise<AppBridgeConfirmPanelOperationResult> => {
      const { operationId, call } = calls.get(intentId)!;
      if (operationId === "left.send" && "primaryKey" in call.target && call.target.primaryKey === left) await firstSend;
      if (operationId === "left.cancel") return { decision: "cancel" };
      if (operationId === "right.cancel") return { decision: "confirm", response: { kind: "dispatched", intentId,
        outcome: { kind: "success", data: { sessionId: right, runId, accepted: true } } } };
      if (operationId === "right.send") return { decision: "confirm",
        response: { kind: "dispatched", intentId, outcome: { kind: "refusal", code: "FORBIDDEN", message: "Right target refused" } } };
      if (operationId === "right.answer") return { decision: "confirm",
        response: { kind: "not-dispatched", intentId, code: "TARGET_CHANGED", message: "Right target changed" } };
      return { decision: "confirm", response: { kind: "dispatched", intentId,
        outcome: { kind: "success", data: { delivery: { delivery: operationId.endsWith(".answer") ? "receipt" : "run" } } } } };
    },
    read: async (request): Promise<ProductPanelReadResponse> => {
      reads.push(request);
      const bound = request.inputs.sessionTarget as { primaryKey: string } | null;
      if (request.operations && bound?.primaryKey === replacement) await replacementDescription;
      return request.operations ? { status: "ready", value: operations }
        : { status: "ready", value: history(bound!.primaryKey) };
    },
    observe(request, handlers) { observations.push({ request, handlers }); return () => {}; },
    expandPageComposer: () => false, messages: {}, locale: ref("en"), defaultLocale: "en",
    nested: () => { throw new Error("No nested panel in this fixture"); },
    navigate: () => { throw new Error("Unexpected navigation"); },
    use: { applicationId: "fixture", useId: "member-sdk" },
  });
  try {
    await sdk.mountPanel({});
    const member = (name: string) => element.querySelector<HTMLElement>(`[data-member="${name}"]`)!;
    const click = (side: string, css: string) => member(side).querySelector<HTMLButtonElement>(`.${css}`)!.click();
    const receipt = (side: string) => JSON.parse(member(side).querySelector("pre")!.textContent!);
    const outOfScope = (name: string) => `Operation '${name}' is not a single-object member write.`;
    const sameReason = (reason: string) => ({ described: reason, refused: reason });
    const notAvailable = "Operation 'send' is not available now.";
    await vi.waitFor(() => expect(element.querySelectorAll('[data-state="ready"]')).toHaveLength(3));

    click("left", "follow");
    await vi.waitFor(() => expect(observations).toHaveLength(1));
    expect(reads.find(request => request.dataName === "history")?.inputs).toEqual({ sessionTarget: selected(left) });
    expect(observations[0]!.request).toMatchObject({ memberPath: [{ member: "left" }], dataName: "reply", runtimeParams: { position: seed } });
    const item = (seq: number, event: AgentSessionPublicEvent) => agentSessionReplyItemSchema.parse({
      type: "event", envelope: { sessionId: left, cursor: { runId, streamId, seq }, timestamp: date, event },
    });
    observations[0]!.handlers.append([
      item(2, { type: "message_start", messageId, message: { role: "assistant", content: [], stopReason: "pending", timestamp: 2 } }),
      item(3, { type: "message_content_changed", messageId, contentIndex: 0, contentKind: "text", delta: "Author text" }),
    ], "next-owner-position");
    await vi.waitFor(() => expect(member("left").querySelector("output")!.textContent).toBe("Author text"));
    expect(member("right").querySelector("output")!.textContent).toBe("");
    observations[0]!.handlers.append([agentSessionReplyItemSchema.parse({
      type: "snapshot", snapshot: {
        ...history(left).latestRun!, cursor: { runId, streamId, seq: 5 },
        pendingMessages: [{ id: messageId, message: { role: "assistant", content: [{ type: "text", text: "Replacement" }],
          stopReason: "pending", timestamp: 2 } }],
      },
    })], "replacement-position");
    observations[0]!.handlers.append([item(6, {
      type: "message_content_changed", messageId, contentIndex: 0, contentKind: "text", delta: " then continued",
    })], "continued-position");
    await vi.waitFor(() => expect(member("left").querySelector("output")!.textContent).toBe("Replacement then continued"));

    click("left", "send");
    await vi.waitFor(() => expect(calls.size).toBe(1));
    click("left", "check-send");
    await vi.waitFor(() => expect(receipt("left").refused).toBeTruthy());
    expect.soft(receipt("left")).toEqual(sameReason(notAvailable));
    confirmFirstSend();
    await vi.waitFor(() => expect(member("left").querySelector("pre")!.textContent).toContain('"run"'));
    click("left", "answer");
    await vi.waitFor(() => expect(member("left").querySelector("pre")!.textContent).toContain('"receipt"'));
    click("left", "cancel");
    await vi.waitFor(() => expect(member("left").querySelector("pre")!.textContent).toContain('"cancel"'));
    click("right", "send");
    await vi.waitFor(() => expect(member("right").querySelector("pre")!.textContent).toContain("Right target refused"));
    click("right", "answer");
    await vi.waitFor(() => expect(member("right").querySelector("pre")!.textContent).toContain("TARGET_CHANGED"));
    click("right", "cancel");
    await vi.waitFor(() => expect(member("right").querySelector("pre")!.textContent).toContain('"accepted": true'));
    click("right", "missing");
    await vi.waitFor(() => expect(member("right").querySelector("pre")!.textContent).toContain("notRegistered"));
    click("right", "check-scope");
    await vi.waitFor(() => expect(receipt("right").targetless).toBeTruthy());
    expect.soft(receipt("right")).toEqual({
      batch: sameReason(outOfScope("batch")),
      targetless: sameReason(outOfScope("targetless")),
      draft: sameReason(outOfScope("draft")),
      denied: sameReason("Owner refused this operation"),
      upload: sameReason(outOfScope("upload")),
    });
    click("checked", "check-send");
    await vi.waitFor(() => expect(receipt("checked")).toEqual(sameReason(outOfScope("send"))));

    mounted!.instance.state.set("right", null);
    await vi.waitFor(() => {
      expect(reads.some(request => request.operations && request.inputs.sessionTarget === null)).toBe(true);
      expect(member("right").querySelector("section")!.dataset.state).toBe("ready");
    });
    click("right", "check-send");
    await vi.waitFor(() => expect(receipt("right")).toEqual(sameReason(notAvailable)));

    mounted!.instance.state.set("left", selected(replacement));
    click("left", "check-send");
    await vi.waitFor(() => expect(receipt("left").described).toBeTruthy());
    expect.soft(receipt("left")).toEqual({ described: "loading", refused: "Operation 'send' is not ready yet." });
    expect.soft(calls.size).toBe(6);
    describeReplacement();
    await vi.waitFor(() => expect(member("left").querySelector("section")!.dataset.state).toBe("ready"));
    click("left", "send");
    await vi.waitFor(() => expect(member("left").querySelector("pre")!.textContent).toContain('"run"'));

    const target = (primaryKey: string) => ({ kind: "object", objectType: AGENT_SESSION, primaryKey });
    expect([...calls.values()]).toEqual([
      { operationId: "left.send", call: { target: target(left), input: { message: "Hello" } } },
      { operationId: "left.answer", call: { target: target(left), input: { message: "Square", replyTo: questionId, selectedOption: 1 } } },
      { operationId: "left.cancel", call: { target: target(left), input: { runId } } },
      { operationId: "right.send", call: { target: target(right), input: { message: "Hello" } } },
      { operationId: "right.answer", call: { target: target(right), input: { message: "Square", replyTo: questionId, selectedOption: 1 } } },
      { operationId: "right.cancel", call: { target: target(right), input: { runId } } },
      { operationId: "left.send", call: { target: target(replacement), input: { message: "Hello" } } },
    ].map(call => ({ applicationId: "fixture", useId: "member-sdk", ...call })));
  } finally {
    mounted?.dispose();
    element.remove();
  }
});
