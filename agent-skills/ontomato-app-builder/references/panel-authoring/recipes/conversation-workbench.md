# Compose a conversation workbench page

Use official SDK blocks for a page whose center is a live conversation. Do not import or copy the platform shell. Official components are not divided into “platform only” and “application usable”: if a platform page uses a page-building block and the catalogue does not offer it, report the missing generic block instead of changing product code or reimplementing it in the panel.

This recipe uses the application-tree format. In an application tree, every component member is a formal projection in `projections/<projectionId>.json`; `manifest.members` only places that projection or another panel. The short inline member syntax in `panel.json` is for platform built-in panels and legacy single-panel registration material, not for a new application tree.

## Composition

A conversation workbench is normally four cooperating members plus application-specific slot content:

1. **Agent navigation** — an `ObjectList` projection bound to `platform:AgentDefinition.conversationCandidates`, so the list and the composer use the same entry-scoped results. Its `choose` event carries the selected agent object reference. Bind it to `agentTarget` and use its primary key for the `agentId` deep link. For a switcher in a column header, use an `AgentPicker` projection with `config.variant: "head"`. Bind `data.rows` to `platform:AgentDefinition.conversationCandidates` and both `inputs.selected` and `outputs.selected` to the same `agentTarget` state as the chat. The compact header trigger shows the selected name and a chevron. The expanded menu uses labels, descriptions and avatars from the read. The picker writes the reference the reader clicks, and the chat resolves the default. A `ConversationEntry` slot that already has candidates can still pass `agents`, `agentId` and `label` and handle `select`.
2. **All-task/session list** — an `ObjectList` projection bound to `platform:AgentSession.tasks`. Pass explicit read parameters instead of relying on server-side page exceptions:
   - `search`: keyword;
   - `limit`: page size;
   - `cursor`: the owner cursor;
   - `agentId` / `agentIds`: one or several agent UUIDs;
   - `agentKinds`: one or several agent kinds;
   - `origins`: an array such as `["user", "scheduled"]` (the third origin is `delegated`; omit the parameter for no origin restriction);
   - `workspaceId`: a workspace UUID or the literal `"none"`.

   A row's `primaryKey` is the chat session ID for both user-started and scheduled-origin sessions. Bind row activation with `@choose` and write that key to the chat's `sessionId` state. Useful row fields include `title`, `agentId`, `agentName`, `agentKind`, `origin`, `workspaceId`, `createdAt`, `updatedAt`, `favorite`, `status`, `running`, `runningStatus`, and `latestRun`. The owner output `openPath` is the platform conversation shell's address; an embedded workbench normally uses the session identity itself instead of navigating there.
3. **Conversation center** — an `AgentChat` projection. Declare its initial selection in `conversationEntry`. Bind `agentTarget` and `sessionTarget` to the selected objects, `agentId` and `sessionId` to their deep-link keys, and `artifact` to the preview selection. Set `"pageComposer": "none"` on the application entry. The chat owns platform session history; the panel must not duplicate it. Opening a cross-agent historical session makes the chat emit `update:agentId`.
4. **Artifact preview beside the conversation** — an `AgentArtifactPreview` projection whose `artifact` input and output are bound to the same panel state as the chat's `artifact` port. Artifact cards in the conversation emit a serializable `{ sessionId, runId, path, title? }` target; the preview resolves content through the signed-in reader's chat host.
5. **Scheduled-task creation** — nest the platform schedules panel `builtin-product-scheduled-tasks` and bind its public state. This reuses the owner's real create form, validation, permission checks, and result handling instead of copying them.

For a dynamic agent link, bind the optional scalar `agentKind` input to a request state in the placing panel. `AgentChat` resolves it from the authorized `AgentDefinition.conversationCandidates` rows. A supplied `agentId` takes precedence even if that ID is unavailable. `conversationEntry` and the application's `defaultAgent` supply the initial selection. When the placing page consumes a URL request, handle the result through the chat's existing `status`, `error`, and `agentTarget` ports. Preserve the draft on refusal and clear the one-shot request when it settles.

For a separate heading, read the picker's `selectedAgentDisplay` with `usePanelOutput("picker", "selectedAgentDisplay")`. It carries only the selected authorized row's `{ id, name, icon }`. During refresh, the last known row can stay visible for the same selection. A missing selected row or an explicit refusal clears the output. Use it only for the matching agent in the current conversation. Keep each chooser's candidate list and writable selection reference in their existing bindings.

## Draft text and an external Stop button

To prefill the composer, bind the chat projection’s `draft` input and output to the same string state field. Keep this field local to the open conversation. Writing text only edits the draft. The composer publishes edits, clears the draft on send, restores it on refusal or cancellation, and clears it when switching agents or sessions. A placing application that supports a `?prefill` link consumes the query parameter and writes the text once.

A Stop button outside the chat, such as the one on a paired full-page view, uses the chat member’s read-only `cancelRunId`. Offer Stop when that output has a value. Invoke the registered `cancel` operation on the selected session with that value as `runId`. The component’s own Stop button uses the same selection.

## Application-tree skeleton

`application.json` excerpt:

```json
{
  "panelUses": [
    {
      "id": "workbench",
      "pageKey": "workbench",
      "panelId": "conversation-workbench",
      "path": "/applications/app-example/workbench",
      "pageComposer": "none",
      "names": { "en": "Conversation workbench" }
    }
  ],
  "initialOpenEntryIds": ["workbench"]
}
```

`panels/conversation-workbench/panel.json` excerpt:

```json
{
  "name": "Conversation workbench",
  "description": "Agent conversations, task history, artifact preview, and scheduled-task creation.",
  "visibility": "domain",
  "manifest": {
    "state": {
      "agent": { "type": { "kind": "scalar", "type": "string" }, "default": null, "deepLink": true },
      "session": { "type": { "kind": "scalar", "type": "string" }, "default": null, "deepLink": true },
      "selectedAgent": { "type": { "kind": "object", "objectType": "platform:AgentDefinition" }, "default": null },
      "selectedSession": { "type": { "kind": "object", "objectType": "platform:AgentSession" }, "default": null },
      "artifact": { "type": { "kind": "json" }, "default": null },
      "scheduleCompose": { "type": { "kind": "scalar", "type": "string" }, "default": null },
      "scheduleValues": { "type": { "kind": "json" }, "default": null },
      "createdTask": { "type": { "kind": "object", "objectType": "platform:Trigger" }, "default": null },
      "createCancelled": { "type": { "kind": "scalar", "type": "boolean" }, "default": null }
    },
    "members": {
      "agents": { "target": { "projectionId": "<agents-projection-uuid>" } },
      "tasks": { "target": { "projectionId": "<tasks-projection-uuid>" } },
      "chat": {
        "target": { "projectionId": "<chat-projection-uuid>" },
        "inputs": {
          "agentTarget": { "state": "selectedAgent" },
          "sessionTarget": { "state": "selectedSession" },
          "agentId": { "state": "agent" },
          "sessionId": { "state": "session" },
          "artifact": { "state": "artifact" }
        },
        "outputs": {
          "agentTarget": { "state": "selectedAgent" },
          "sessionTarget": { "state": "selectedSession" },
          "agentId": { "state": "agent" },
          "sessionId": { "state": "session" },
          "artifact": { "state": "artifact" }
        }
      },
      "preview": {
        "target": { "projectionId": "<preview-projection-uuid>" },
        "inputs": { "artifact": { "state": "artifact" } },
        "outputs": { "artifact": { "state": "artifact" } }
      },
      "schedules": {
        "target": { "panelId": "builtin-product-scheduled-tasks" },
        "inputs": {
          "workspace": { "literal": "agent" },
          "app": { "literal": "agents" },
          "workspaceAgent": { "state": "agent" },
          "workspaceCompose": { "state": "scheduleCompose" },
          "initialValues": { "state": "scheduleValues" }
        },
        "outputs": {
          "workspaceCompose": { "state": "scheduleCompose" },
          "createdTask": { "state": "createdTask" },
          "createCancelled": { "state": "createCancelled" }
        }
      }
    }
  }
}
```

`projections/<chat-projection-uuid>.json`:

```json
{
  "name": "Conversation",
  "description": "Live conversation with the selected agent.",
  "visibility": "domain",
  "componentId": "@ontomato/sdk:AgentChat",
  "inputs": {
    "agentTarget": { "kind": "object", "objectType": "platform:AgentDefinition" },
    "sessionTarget": { "kind": "object", "objectType": "platform:AgentSession" },
    "sessionId": { "kind": "scalar", "type": "string" },
    "agentId": { "kind": "scalar", "type": "string" },
    "artifact": { "kind": "json" }
  },
  "outputs": {
    "agentTarget": { "kind": "object", "objectType": "platform:AgentDefinition" },
    "sessionTarget": { "kind": "object", "objectType": "platform:AgentSession" },
    "sessionId": { "kind": "scalar", "type": "string" },
    "agentId": { "kind": "scalar", "type": "string" },
    "artifact": { "kind": "json" }
  },
  "data": {
    "candidates": { "source": { "type": { "kind": "PlatformObjectType", "id": "platform:AgentDefinition" } }, "read": "conversationCandidates", "params": {} },
    "history": { "source": { "object": { "input": "sessionTarget" } }, "read": "history", "params": {} },
    "reply": { "source": { "object": { "input": "sessionTarget" } }, "read": "reply", "params": {} },
    "taskSnapshot": { "source": { "object": { "input": "sessionTarget" } }, "read": "taskSnapshot", "params": {} },
    "taskProcess": { "source": { "object": { "input": "sessionTarget" } }, "read": "taskProcess", "params": {} },
    "runArtifacts": { "source": { "object": { "input": "sessionTarget" } }, "read": "runArtifacts", "params": {} }
  },
  "operations": {
    "createSession": { "operation": { "kind": "PlatformOperation", "id": "agents.createSession" }, "target": { "input": "agentTarget" } },
    "send": { "operation": { "kind": "PlatformOperation", "id": "agentSessions.send" }, "target": { "input": "sessionTarget" } },
    "answer": { "operation": { "kind": "PlatformOperation", "id": "agentSessions.answer" }, "target": { "input": "sessionTarget" } },
    "cancel": { "operation": { "kind": "PlatformOperation", "id": "agentSessions.cancel" }, "target": { "input": "sessionTarget" } }
  },
  "config": { "showHeader": true },
  "conversationEntry": {
    "target": { "kind": "id", "id": "<starting-agent-uuid>" }
  }
}
```

The component supplies `before` when loading older messages, `position` when opening live replies, `taskId` for the expanded task card, and `runId` for the run whose artifacts it needs. Set these parameters at read time.

Formal projections write the same target variants as objects: `{ "kind": "page-default" }`, `{ "kind": "id", "id": "…" }`, or `{ "kind": "preset", "agentKind": "…" }`. The `"page-default"` string is only the short inline member shorthand.

`projections/<preview-projection-uuid>.json`:

```json
{
  "name": "Artifact preview",
  "description": "Preview the artifact selected in the conversation.",
  "visibility": "domain",
  "componentId": "@ontomato/sdk:AgentArtifactPreview",
  "inputs": { "artifact": { "kind": "json" } },
  "outputs": { "artifact": { "kind": "json" } },
  "data": {},
  "config": { "showHeader": true, "inline": true }
}
```

`projections/<tasks-projection-uuid>.json`:

```json
{
  "name": "All tasks",
  "description": "Conversation sessions from user and scheduled origins.",
  "visibility": "domain",
  "componentId": "@ontomato/sdk:ObjectList",
  "inputs": {},
  "outputs": {},
  "data": {
    "rows": {
      "source": { "type": { "kind": "PlatformObjectType", "id": "platform:AgentSession" } },
      "read": "tasks",
      "params": {
        "origins": { "literal": ["user", "scheduled"] },
        "limit": { "literal": 20 }
      }
    }
  },
  "config": {
    "layout": "list",
    "subtitleField": "agentName",
    "statusField": "runningStatus",
    "searchable": true
  }
}
```

The agents list is the same shape with `platform:AgentDefinition.conversationCandidates` and usually a compact list layout. Use `@choose` for both lists; no raw row record reaches panel code.

## Template wiring

A conversation workbench normally gives the chat column a definite height. `<projection>` renders inside the platform's
`.sdk-panel-member` wrapper, so size that wrapper in the panel CSS when the chat or preview must fill its cell — the
component inside cannot infer the cell height for you. To adjust the visual appearance of `AgentChat`, `ObjectList`, or
`AgentPicker` (such as hiding a built-in header button, changing card height, or adjusting colors and spacing), write
scoped panel CSS under a container class or `[data-member="<slot>"]` using the part names published for this release in
`docs/components/<Name>.md`; reserve `config` for behavior and data. See
[Override official component appearance with panel CSS](controls-and-guardrails.md#override-official-component-appearance-with-panel-css).

```css
.workbench {
  display: grid;
  grid-template-columns: 16rem minmax(0, 1fr) minmax(0, 1fr);
  height: 100%;
  min-height: 0;
}
.workbench > section,
.workbench > aside {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.workbench .chat-column > .sdk-panel-member,
.workbench .preview-column > .sdk-panel-member {
  height: 100%;
  min-height: 0;
}
```

```html
<div id="app" class="workbench">
  <aside>
    <projection slot="agents" @choose="selectAgent"></projection>
    <projection slot="tasks" @choose="openTask"></projection>
  </aside>

  <section class="chat-column">
    <projection
      slot="chat"
      @run-complete="onRunComplete"
    >
      <template #header-actions="session">
        <sdk-button
          v-if="session.sessionId && session.hasInitialInstruction"
          @click="prepareSchedule(session)"
        >Schedule from session</sdk-button>
      </template>
    </projection>
  </section>

  <section class="preview-column">
    <projection slot="preview"></projection>
  </section>
</div>
<projection v-if="scheduleCompose" slot="schedules"></projection>
```

```js
function selectAgent(agent) {
  instance.state.setState({ selectedAgent: agent, agent: agent.primaryKey, selectedSession: null, session: null, artifact: null });
}
function openTask(task) {
  instance.state.setState({ selectedSession: task, session: task.primaryKey, artifact: null });
}
async function prepareSchedule(session) {
  const instruction = await session.initialInstruction();
  instance.state.setState({
    scheduleValues: {
      "/task/title": session.title ?? "",
      "/agentId": session.agentId,
      "/instruction": instruction,
      "/task/enabled": true
    },
    createdTask: null,
    createCancelled: null,
    scheduleCompose: "new"
  });
}
```

Editable schedule defaults use the owner's field pointers. The common task fields are `/task/title`, `/agentId`, `/instruction`, `/task/frequency`, `/task/enabled`, `/task/description`, `/task/executorId`, `/task/coauthorIds`, `/task/timeZone`, and `/task/notifyEmail`. `initialValues` supplies editable defaults; it does not hide or lock fields. Watch `createdTask` and `createCancelled` in the parent panel and clear `scheduleValues` after the attempt is consumed.

## Generic extension points

Read `sdk read docs/components/AgentChat.md` and `AgentArtifactPreview.md` before authoring. In particular:

- `#welcome` and `#conversation-empty` customize the first visible state without replacing the conversation.
- `#message-actions` renders in the response footer and receives the standard message context, including the run and session identifiers. For actions on a committed workspace revision, use the named `workspaceCommit` when present.
- `#artifact-link` customizes Markdown artifact cards and `#artifact` customizes the rendered body. Render `<component :is="scope.fallback.component" v-bind="scope.fallback.props" />` for artifacts using the platform rendering. `#artifact-actions` adds controls and receives `{ artifact, title, caption? }`.
- On `AgentChat`, `customInput(text) => boolean` selects which user messages use `#input`. The slot receives `{ inputId, text, queued, run, preparationFailed }`. `inlineArtifactAlreadyShown(runId, path)` can reduce a Markdown artifact link to its label when the application already renders that artifact inline.
- Both components accept `artifactRenderers` for body renderer overrides by path pattern or extension. Pass these overrides and the chat predicates through the placement's runtime `:values`. `AgentArtifactPreview` also accepts an optional `continueConversation(message): Promise<void>` callback through `:values` for renderers that request continuation. Back that callback with the application's declared session operation.
- `#header-actions` exposes the current session ID, agent ID, title, origin, whether an initial instruction exists, and the initial-instruction reader.

## Message feedback

In a formal panel, `AgentChat` automatically uses the authenticated host's trusted feedback port for its built-in response feedback. The platform handles calls and storage. Leave the `feedback` prop unset in application panels. An explicit `feedback` prop takes precedence over the injected port (`props.feedback ?? chatHost?.feedback`). The candidate preview host supplies no feedback port.

## Select reports from run artifacts

`@run-complete` emits `{ sessionId, runId, ok, artifacts? }` once for a run observed by the open chat. Historical runs are read through history. A successful `runArtifacts({ runId })` read returns the full list for the run, including `[]` when it produced no artifacts. A failed read emits `error` and leaves `artifacts` absent. Keep the current selection on read failure. The run outcome `ok` and artifact read availability are independent.

For automatic preview, consider completions for the selected session and apply the application's report convention to `artifacts`. For example, pick the newest `report.md` or `report-*.md` by `createdAt` and `seq` and set the shared `artifact` state to `{ sessionId, runId, path, title? }`.

To restore historical reports, page the selected session's `history` read using `before` to enumerate its `runs`. Read `runArtifacts({ runId })` on that session for each relevant run and surface read failures. Pass the selected report target to `AgentArtifactPreview` to resolve through the host by `sessionId`, `runId`, and `path`. `latestRun` covers only one run and cannot establish the session's report history.

## Example: report actions and PPT generation

The platform supplies general artifact links, renderers, previews, downloads, and declared session operations. DataAgent owns its PPT form, cover semantics, prompt, progress, result recognition, and retry. Presentations use the same artifact hooks and download naming as other files.

1. Add report controls in `AgentArtifactPreview`'s `#artifact-actions` slot for the resolved report. Bind each report operation to the authorized `platform:AgentSession` object that owns that artifact. For PDF and dashboard actions, pass the artifact's `id` as `artifactId`.

   | Control | Member operation and input |
   | --- | --- |
   | Download PDF | Bind `agentSessions.downloadReportPdf` and run it with `{ artifactId }`. The SDK saves the returned PDF. |
   | Create dashboard | Bind `agentSessions.createReportDashboard` and run it with `{ artifactId, name }`. Use the created dashboard reference from the successful receipt. |
   | Stage a cover file | Bind `agentSessions.stageFile` to a `FileUploadControl` projection. The platform operation is a targeted `batch: false` upload with input `file`, explicit `accept: "any"`, and a size limit. Read `response.outcome.data.path` on `@uploaded`. The platform assigns the path relative to the session workspace. The input takes only the uploaded file. |

   Cover staging and dashboard creation run in the formal host. Candidate preview cannot execute these report writes.

2. On PPT form submission, build the application prompt from the report and options, including the returned cover path if supplied. With the report's session selected, call the declared `chat.send` binding using `usePanelOperation("chat", "send", { entry: false }).run({ message })` from the panel. Create the operation handle in synchronous `setup()`; `entry: false` keeps this form submit from registering a separate page action. Check the operation receipt and its returned delivery before showing a run as started. Use the same binding for an explicit retry.
3. Pass the application's PPT prompt predicate as `customInput` and render the progress or error card in `#input` using `input.run` and `input.preparationFailed`. Recognize a result using the application's naming rule, such as a same-directory, same-stem `.pptx` in the run artifacts. Use the generic `#artifact-link` fallback or render the application's own card. The platform provides no dedicated PPT card.

## Scheduled task creation from a session

Prefer the nested schedules panel shown above. It already owns application/target choices, frequency control, validation, create operation, cancellation, and the created-object receipt. The parent supplies only session-derived `initialValues` and observes `createdTask` / `createCancelled`. After `createdTask`, return to the conversation or select the created task according to the application's own navigation rule.

Use a standalone `ObjectForm` only when the page needs a materially different creation flow. In that case bind `platform:Trigger.createForm` and the `triggers.create` operation explicitly; do not copy the schedules panel's form logic into panel code.

## Custom conversation presentation

Use a domain component with `component.mjs` when you need a custom conversation layout. Declare
`history` as a value datum with runtime parameter `before` and `reply` as an append datum with
runtime parameter `position`. Bind both to the same `sessionTarget` object input. Bind the local
operations `send`, `answer`, and `cancel` to `agentSessions.send`, `agentSessions.answer`, and
`agentSessions.cancel` on that input. A template alone can render what it receives. The component
module owns its member reads, live state, and event handlers.

Create `const readHistory = useMemberRead("history")` in `setup()`, then call `await readHistory({})`
for the tail. Runtime
selects its window using user and assistant messages. In a long tail it looks back for at least
50 of those messages spanning at least two runs and cuts at a user message, subject to a ceiling
of 500 such messages. Shorter sessions can fit in one page. The returned list can also contain
other public facts, so its length does not predict paging. Offer “load earlier” only when
`page.olderCursor` is present. Pass it unchanged as `{ before: page.olderCursor }` and merge that
page by message identity into the same session. `olderCursor` exists when an earlier non-system
message exists before the first returned message.

For each selected session, stop its previous observation and discard any in-flight result for
the former selection. Render the new history and use its running cut to open the reply. This
example runs with a Vue effect scope for the selected session, kept in the component's `setup()`.

For a pagination check, use a conversation you own with at least 26 completed turns, each with a user message and a final assistant message. Use the returned cursor to load earlier messages while the existing reply observation stays open.

Keep each read’s error and retry UI with the datum that produced it. When a live value such as `taskSnapshot` returns to `ready`, render its new value and clear that datum’s error. A successful reply snapshot cannot settle a separate history or artifact request. Handle each explicit read’s result at its call site.

```js
import { effectScope, shallowRef, watch } from "vue";
import { observeMemberData, useMember, useMemberRead } from "@ontomato/sdk/panel";
import { createAgentSessionReadState } from "@ontomato/sdk/chat";

export default {
  setup() {
    const member = useMember();
    const readHistory = useMemberRead("history");
    const observeReply = observeMemberData("reply");
    const history = shallowRef(null);
    const reply = shallowRef(null);
    const historyError = shallowRef(null);
    const replyError = shallowRef(null);

    watch(() => member.inputs.value.sessionTarget?.primaryKey, async (sessionId, _previous, onCleanup) => {
      const selection = effectScope();
      onCleanup(() => selection.stop());
      history.value = null;
      reply.value = null;
      historyError.value = null;
      replyError.value = null;
      if (!sessionId) return;

      let result;
      try {
        result = await readHistory({});
      } catch (error) {
        if (selection.active) historyError.value = String(error);
        return;
      }
      if (!selection.active) return;
      if (result.status !== "ready") {
        historyError.value = result.message ?? result.reason ?? null;
        return;
      }

      history.value = result.value;
      const { latestRun, messages, replyPosition } = result.value;
      if (!latestRun || replyPosition === null) return;
      const reader = createAgentSessionReadState(latestRun, messages);
      reply.value = reader.value;
      const stop = selection.run(() => observeReply(items => {
        for (const item of items) reader.apply(item);
        reply.value = reader.value;
        replyError.value = null;
        if (reader.value.run.status === "stopped") queueMicrotask(stop);
      }, {
        fixedParams: { position: replyPosition },
        onEnd(result) {
          if (result.status === "forbidden") reply.value = null;
          replyError.value = result.message ?? result.reason ?? null;
        },
      }));
    }, { immediate: true });

    return { history, reply, historyError, replyError };
  },
};
```

Pass `replyPosition` unchanged, independently of the history paging cursor. It is absent as a
usable position on older pages or when the latest run is stopped or unavailable. Use the reducer
for both events and replacement snapshots. A temporary disconnect or hidden tab leaves the same
observation's last consumed position with the host. Let the host resume that observation.
An explicit stop ends it. A separately selected session starts from its own history.

Create `const send = useMemberOperation("send")` in `setup()`. Use its `state` to show whether
the owner offers the operation. On the reader's action, call `await send.run({ message })`.
Use `answer.run({ message, replyTo, selectedOption })` for the question's request ID and optional
zero-based option index. Use `cancel.run({ runId })` for the running operation. If
`decision === "cancel"`, keep the draft. Otherwise check `response.kind` and the dispatched
`outcome` before clearing it. Show refusal or preparation errors to the reader. A successful
answer with `delivery.delivery === "receipt"` starts no new run. A successful cancel receipt
means the request was accepted. Continue reading until the run's stopped state is consumed.
When a delivery starts a new run, read the tail again and use the new run's `replyPosition`.
If the receipt belongs to the run you already observe, keep that observation.

Create one handle per local operation in the same `setup()`. This receipt handler reports errors
to a ref. It returns the owner's data only after a confirmed, successful dispatch.

```js
import { shallowRef } from "vue";
import { useMemberOperation } from "@ontomato/sdk/panel";

// In setup().
const writeError = shallowRef(null);
const send = useMemberOperation("send");
const answer = useMemberOperation("answer");
const cancel = useMemberOperation("cancel");

async function write(operation, input) {
  writeError.value = null;
  try {
    const receipt = await operation.run(input);
    if (receipt.decision === "cancel") return null;
    const { response } = receipt;
    if (response.kind === "not-dispatched") {
      writeError.value = response.message;
      return null;
    }
    const { outcome } = response;
    if (outcome?.kind === "success") return outcome.data;
    writeError.value = outcome?.message ?? "The operation returned no success receipt.";
  } catch (error) {
    writeError.value = String(error);
  }
  return null;
}

// In the corresponding UI handlers:
// await write(send, { message });
// await write(answer, { message, replyTo, selectedOption });
// await write(cancel, { runId });
```
