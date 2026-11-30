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

Use a domain component with `component.mjs` when you need a custom conversation layout. On the
projection, bind `history`, `reply`, `taskSnapshot`, and `taskProcess` to the same
`sessionTarget` object input. Bind the projection's local `send`, `answer`, and `cancel`
operations to `agentSessions.send`, `agentSessions.answer`, and `agentSessions.cancel` on that
input. These are the bindings that `useMemberOperation` resolves. The domain component's
`declaration.operations` array advertises component capabilities as `{ name, handlerRef }`
descriptors. Use `"operations": []` when the component only calls operations supplied by the
projection. The projection's operation binding supplies both the platform operation and its target.

Read `history` with `{}` for the authoritative tail. Runtime selects its window using user and
assistant messages. In a long tail it looks back for at least 50 of those messages spanning at least
two runs and cuts at a user message, up to 500 such messages. Other public facts can also appear in
the page. Offer “load earlier” when `page.olderCursor` is present and pass it unchanged as
`{ before: page.olderCursor }`. Merge earlier pages by message identity under the same selection.
Open reply observations from the tail's `replyPosition` unchanged. A stopped run or an older page
has no usable reply position.

In the example below, the same tail reader handles initial selection, accepted operations, and the
final history reread. A live observation of the same run and stream stays open and owns its
acknowledged position through transport interruption. Once the observation ends, a later tail read
can open that same stream from the owner's current position. Each expanded inline task has its own
child reader. The example shows one open card at a time.

```js
import { effectScope, shallowRef, watch } from "vue";
import { observeMemberData, useMember, useMemberData, useMemberOperation, useMemberRead } from "@ontomato/sdk/panel";
import { createAgentSessionReadState } from "@ontomato/sdk/chat";

export default {
  setup() {
    const member = useMember();
    const readHistory = useMemberRead("history");
    const observeReply = observeMemberData("reply");
    const observeTaskProcess = observeMemberData("taskProcess");
    const taskSnapshot = useMemberData("taskSnapshot");
    const send = useMemberOperation("send");
    const answer = useMemberOperation("answer");
    const cancel = useMemberOperation("cancel");
    const draft = shallowRef("");
    const history = shallowRef(null);
    const reply = shallowRef(null);
    const taskProcess = shallowRef(null);
    const historyError = shallowRef(null);
    const replyError = shallowRef(null);
    const taskProcessError = shallowRef(null);
    const writeError = shallowRef(null);
    let current = null;
    let expandedTask = null;

    function closeReply(selection) {
      const observation = selection.observation;
      selection.observation = null;
      observation?.release?.();
    }

    function followTail(selection, page) {
      const { latestRun, messages, replyPosition } = page;
      if (!latestRun) {
        closeReply(selection);
        selection.reader = null;
        reply.value = null;
        return;
      }
      let reader = selection.reader;
      const cut = latestRun.cursor;
      const previous = reader?.value.cursor;
      if (!previous || previous.runId !== cut.runId || previous.streamId !== cut.streamId) {
        closeReply(selection);
        reader = selection.reader = createAgentSessionReadState(latestRun, messages);
      } else if (cut.seq > previous.seq) {
        reader.applyHistoryCut(latestRun);
      }
      const process = page.runs.find(run => run.id === cut.runId)?.process ?? [];
      reply.value = reader.mergeHistory(messages, process);
      if (reader.value.run.status === "stopped") {
        closeReply(selection);
        return;
      }
      if (selection.observation || replyPosition === null) return;

      const observation = selection.observation = { release: null };
      const isCurrent = () => current === selection && selection.observation === observation;
      replyError.value = null;
      observation.release = selection.scope.run(() => observeReply(items => {
        if (!isCurrent()) return;
        for (const item of items) reader.apply(item);
        reply.value = reader.value;
        replyError.value = null;
        if (reader.value.run.status === "stopped") queueMicrotask(() => {
          if (!isCurrent()) return;
          closeReply(selection);
          void refreshTail(selection);
        });
      }, {
        fixedParams: { position: replyPosition },
        onEnd(result) {
          if (!isCurrent()) return;
          closeReply(selection);
          if (result.status === "forbidden") {
            selection.readVersion++;
            selection.reader = null;
            history.value = null;
            reply.value = null;
            collapseTask();
          }
          replyError.value = result.message ?? result.reason ?? null;
        },
      }));
    }

    async function refreshTail(selection = current) {
      if (!selection || current !== selection) return;
      const version = ++selection.readVersion;
      const isCurrent = () => current === selection && selection.readVersion === version;
      try {
        const result = await readHistory({});
        if (!isCurrent()) return;
        if (result.status !== "ready") {
          if (result.status === "forbidden") {
            closeReply(selection);
            selection.reader = null;
            history.value = null;
            reply.value = null;
            collapseTask();
          }
          historyError.value = result.message ?? result.reason ?? "Could not read history.";
          return;
        }
        historyError.value = null;
        const page = result.value;
        history.value = page;
        if (selection.awaitingRun === page.latestRun?.run.id) selection.awaitingRun = null;
        followTail(selection, page);
      } catch (error) {
        if (isCurrent()) historyError.value = String(error);
      }
    }

    async function write(operation, input) {
      const selection = current;
      if (!selection) return null;
      writeError.value = null;
      try {
        const receipt = await operation.run(input);
        if (current !== selection || receipt.decision === "cancel") return null;
        const { response } = receipt;
        if (response.kind === "not-dispatched") {
          writeError.value = response.message;
          return null;
        }
        const { outcome } = response;
        if (outcome?.kind !== "success") {
          writeError.value = outcome?.message ?? "The operation returned no success receipt.";
          return null;
        }
        const data = outcome.data;
        const delivery = data.delivery;
        if (delivery?.delivery === "run" || (delivery?.delivery === "steer" && delivery.status === "starting")) {
          selection.awaitingRun = delivery.runId;
        }
        await refreshTail(selection);
        return current === selection ? data : null;
      } catch (error) {
        if (current === selection) writeError.value = String(error);
        return null;
      }
    }

    async function sendMessage() {
      const message = draft.value;
      if (!message.trim()) return;
      if (await write(send, { message }) && draft.value === message) draft.value = "";
    }

    function answerQuestion(message, replyTo, selectedOption) {
      return write(answer, { message, replyTo, ...(selectedOption === undefined ? {} : { selectedOption }) });
    }

    function stopRun(runId) {
      return write(cancel, { runId });
    }

    function collapseTask() {
      const observation = expandedTask;
      expandedTask = null;
      observation?.release?.();
    }

    function expandTask(task) {
      collapseTask();
      taskProcess.value = null;
      taskProcessError.value = null;
      const selection = current;
      if (!selection || task.root.sessionId !== selection.id || task.kind !== "agent" || task.process.mode !== "inline") return;
      let reader;
      const observation = expandedTask = { release: null };
      const isCurrent = () => current === selection && expandedTask === observation;
      observation.release = selection.scope.run(() => observeTaskProcess(items => {
        if (!isCurrent()) return;
        for (const item of items) {
          if (reader) reader.apply(item);
          else {
            if (item.type !== "snapshot") throw new Error("Expected a task process snapshot first.");
            reader = createAgentSessionReadState(item.snapshot);
          }
        }
        if (reader) {
          taskProcess.value = reader.value;
          if (reader.value.run.status === "stopped") queueMicrotask(() => {
            if (isCurrent()) collapseTask();
          });
        }
      }, {
        fixedParams: { taskId: task.id },
        onEnd(result) {
          if (!isCurrent()) return;
          if (result.status === "forbidden") taskProcess.value = null;
          taskProcessError.value = result.message ?? result.reason ?? null;
          collapseTask();
        },
      }));
    }

    watch(() => member.inputs.value.sessionTarget?.primaryKey, (sessionId, _previous, onCleanup) => {
      history.value = null;
      reply.value = null;
      taskProcess.value = null;
      historyError.value = null;
      replyError.value = null;
      taskProcessError.value = null;
      writeError.value = null;
      if (!sessionId) return;
      const selection = current = {
        id: sessionId, scope: effectScope(), reader: null, observation: null, readVersion: 0, awaitingRun: null,
      };
      onCleanup(() => {
        current = null;
        closeReply(selection);
        collapseTask();
        selection.scope.stop();
      });
      void refreshTail(selection);
    }, { immediate: true });

    watch(taskSnapshot, result => {
      if (!current?.awaitingRun || result.status !== "ready" || result.refreshing || result.value.sessionId !== current.id) return;
      if (result.value.preparationFailures.some(item => item.runId === current.awaitingRun)) current.awaitingRun = null;
      void refreshTail(current);
    });

    return {
      draft, history, reply, taskSnapshot, taskProcess, historyError, replyError, taskProcessError, writeError,
      sendState: send.state, answerState: answer.state, cancelState: cancel.state,
      refreshTail, sendMessage, answerQuestion, stopRun, expandTask, collapseTask,
    };
  },
};
```

Use each handle's `state` to decide whether it is offered. For an answer, pass the question's
request ID as `replyTo` and its optional zero-based option index as `selectedOption`. Keep the
answer draft until `answerQuestion` returns the owner's success data. Confirmed, dispatched
success is the gate for clearing input. A confirmation cancellation leaves input and observation
in place. A `not-dispatched` response shows its message. Refusal, failure, and an absent outcome
also leave input in place.

| Successful receipt | Reply behavior |
| --- | --- |
| `run` | Read the tail to find the new run. If it is still queued, use task snapshot changes to reread until the owner supplies its running cut or a preparation failure. |
| `steer` | Reconcile the existing run from the tail. Preserve its live observer. If that observer ended, open from the latest usable owner position. |
| `receipt` | Read updated history and questions. The receipt itself creates no run. |
| `cancel` accepted | Reread the tail and consume the run's stopped state. An accepted stop alone does not settle the reply. |

Render the current `taskSnapshot` as a whole value. For `kind: "agent"`, show `agentName`,
`title`, `status`, and any `error`. Open an inline task with its own fixed `taskId` and fold
its initial snapshot, later events, and replacement snapshots through the task overload of
`createAgentSessionReadState`. Render the child reader's messages and process. On collapse,
release the observation. On terminal delivery, consume the whole batch before releasing it
and keep the resulting child view available. Expanding again can read a fresh initial snapshot.
For a `page` process, render the owner's `process.href`.

For `kind: "quality"`, use a localized “Quality review” label. Display `status`, any `error`,
and the datasets under `checks.datasets` using each dataset's `title` or its `id` if title is
null. Once `result` is present, use its `score`, `summary` when present, `conclusion`, and
`fittedQuestion`. This card's display comes from the task snapshot.

For a pagination check, use an owned conversation with at least 26 completed turns with a user
message and final assistant message each. Load earlier pages with the returned cursor while
the existing reply observation stays open. Keep each datum's error and retry UI with the read
that produced it.
