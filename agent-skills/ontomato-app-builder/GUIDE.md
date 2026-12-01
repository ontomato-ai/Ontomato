# Build a panel application

**Application IDs start with `app-`. Put application and entry paths under `/applications/<app-id>/`.**

Run these through `node "$SKILL/scripts/ontomato.mjs"`.

```text
sdk current
sdk read docs/components.md
sdk read docs/components/<Name>.md
panel type <id> [--read <name>]
panel check <dir>
```

Use `sdk current` for release information and `panel type` for object types. There is no `sdk list` or top-level `read ObjectType`.

Follow the [Product Layer and Application Composition Standard](references/app-standard/references/standard.md) and the current SDK guide. Use current product records. Keep business logic and permission checks with the resource owners. Use the deployment, domain and authorized business scope already established with the user. Obtain technical names, IDs, parameters and relationships from the platform through its discovery commands and owner interfaces.

Start with the [Vue panel skill](references/panel-authoring/SKILL.md) and choose a matching [page template](references/templates/README.md). When moving an already-built page into the product layer, read [Migrating an existing page into the product layer](references/migrate-existing-page.md) alongside the [application decomposition skill](references/app-standard/SKILL.md).

Use the [panel authoring recipes](SKILL.md#what-you-want-to-do--where-to-look) (`references/panel-authoring/recipes/`) for lists, headers, file uploads and dialog forms,
[member fields](references/panel-authoring/FIELDS.md) for bindings and controls, and
[panel runtime](references/panel-authoring/RUNTIME.md) for hooks, overlays and assistant interaction.

## Connection and workspace

Run `node <skill>/scripts/ontomato.mjs <command>`. JSON arguments accept inline JSON or `@file`; use `--lang <tag>` for the response language.

- Inside the platform, the runtime provides `ONTOMATO_WORKBENCH_URL`, `ONTOMATO_ONTOLOGY_URL`, and a session credential. The CLI resolves the session's workspace through Workbench when a command needs it. Edit the mounted `work/` directory directly. Do not import this directory back into itself, execute `git commit`, or write credentials into it. The runtime makes one commit after a changed run, using the first line of the user request; an unchanged run produces no commit.
- Outside the platform, set `ONTOMATO_URL` to the deployment base URL, including any deployment prefix. The shipped
  `application.yml` contains only `envUrl`. The public edition is anonymous. For an authenticated deployment, supply
  `ONTOMATO_TK` for a browser session or `ONTOMATO_API_KEY` for an issued API key. Follow the
  [local-source recipe](references/panel-authoring/recipes/register-and-open.md) to preview and publish an application.

A workspace is the application source tree. Business definitions remain in Java; do not copy them into it as a second source of truth. Keep downloaded documentation and scratch files outside the source tree. Errors are returned directly; report the actual cause and fix within the authorized scope.

### Connect the CLI from a signed-in browser

1. In your signed-in Ontomato tab, open browser developer tools. In Chromium, go to **Application → Local Storage**,
   select the Ontomato origin, and copy the value of `data_agent_token`. You can also find the same value under
   **Network → Fetch/XHR → Headers → Request Headers → tk** on an authenticated Ontomato API request.
2. In Bash or Zsh, set the deployment base URL, then paste the value at the silent prompt and press Enter.

   ```sh
   export ONTOMATO_URL='https://your-host.example/your-deployment-prefix'
   unset ONTOMATO_API_KEY
   IFS= read -rs ONTOMATO_TK
   export ONTOMATO_TK
   node "$SKILL/scripts/ontomato.mjs" panel type --all > /dev/null
   ```

   If the deployment has no prefix, use the origin alone. The CLI sends the value in the `tk` header. An API key
   takes precedence when both variables are set. Keep the token in the shell environment. If it expires, sign in
   again and repeat the steps.

## Panels and application uses

For conversations in an application, place the official `AgentChat` component, customize it with style overrides and slots, and request an enhancement to `AgentChat` if it lacks a capability the application needs.

For an agent switcher, bind the official `AgentPicker` projection's `rows` to
`AgentDefinition.conversationCandidates` and wire both `selected` ports to the chat's `agentTarget`.
The `head` trigger fits the selected agent's name and chevron. Long names truncate to the available width. The menu shows each agent's avatar, name and description, with a check beside the current agent. Choosing an item updates the shared reference.
For a separate heading, read `selectedAgentDisplay` for the active conversation's matching agent. This read-only output carries `{ id, name, icon }` for the selected authorized row or `null`. Keep the chooser's menu bound to its own candidates.
See the [conversation workbench recipe](references/panel-authoring/recipes/conversation-workbench.md).

For reply delivery controls, set `AgentChat` `config.resultActions: true`. When the selected session projection also
declares `downloadReportPdf` and `createReportDashboard`, the built-in action row calls those owner operations. If an
owner operation is absent, the same control uses `requestArtifactAction` to request a new run through the declared
`send` operation; that request is available only while a session is selected, the chat is not busy, and the send is
accepted as a run. PPT follows this same request path. The projection ref exposes
`component.requestArtifactAction(message)` for an application-specific control that needs the same admission.

`AgentChat` and `AgentArtifactPreview` use the host-provided artifact action component by default. A custom
`#artifact-actions` slot takes precedence; omit the slot when the host actions are sufficient, and do not duplicate
them inside a custom slot. See [conversation result actions](references/panel-authoring/recipes/conversation-workbench.md#conversation-result-actions).

For a management page, pick a [page template](references/templates/README.md) (prefer
[two-entry-catalog-detail](references/templates/two-entry-catalog-detail/README.md) for multi-column catalogs with
full-width detail), read the [management page wiring recipes](references/management-pages.md), or run `panel scaffold`.

1. **Discover read functions and operations.** Run `panel type <type-id>` and compare result shapes with official
   component data ports in `sdk read docs/components.md` (overview) and `sdk read docs/components/<Name>.md` (single page).
   - For customer ontology classes (e.g. `Student`, `Order`), projections only bind read and write functions —
     `bindsElement` indicates applicable ontology element types, while every actual binding must go through a
     projection's declared read or operation (binding a class alone is rejected). Bind the platform's generic read
     functions (`query`, `record`, `form`, `createForm` shown under `panel type <class>`), MetricViews for
     filtered/calculated reads (declare `sourceObjectTypes` so writes auto-refresh metrics), and Actions for writes
     (including object-targeted Actions for edits and top-level targetless Actions with `target: { source: "none" }`
     for object creation and global operations).
   - For `platform:*` types (e.g. `platform:Relationship`, `platform:Application`), bind their built-in platform reads
     and management operations.
2. **Respect boundaries and lookup order.**
   - **Hierarchy**: platform sidebar → default app menu or a [frame for shared state](references/templates/app-frame/README.md) →
     current entry panel → nested panels, projections, and data-free SDK UI primitives.
   - **Components first, CSS for appearance, `config` for behavior and data**: follow the lookup order — (1) official
     defaults, (2) panel CSS and `--sdk-*` theme tokens for appearance (size, spacing, colors, arrangement, showing or
     hiding a built-in part — never request a platform config option for visual styling; prefer the part class names
     published for this release in `docs/components/<Name>.md` and `components.json`, while unlisted internal classes
     may also be styled as implementation details), (3) `config` for behavior and data (`ObjectList` `columns` /
     `valueMap` / `rowActions`, `ObjectSummary`, `ObjectHeader`, `ObjectForm` `presentation` / `groups` / `actions`,
     `OperationButton` `hideWhenUnavailable` — hiding a button is appearance, making a disallowed action clickable is
     not), (4) standard Vue slots (`#cell-<key>`, `#actions`, `#row-detail`, `#field-<dotPath>`) with a slot-only domain
     component in `manifest.components` or nested `<projection :inputs="{ target: ref }">`, (5) a dedicated domain
     component only as a last resort. See
     [Controls & guardrails](references/panel-authoring/recipes/controls-and-guardrails.md#override-official-component-appearance-with-panel-css)
     for examples (hiding a built-in button, adjusting card height, changing the primary color).
   - **Panels lay out and wire**: write layout in normal HTML, CSS (`@container`), and Vue, and reuse SDK layout tags
     such as `<two-pane-layout>` when they match the interaction. Place
     `<page-header>` at the top of `panel.html` when needed and wire edit Save/Discard with `usePanelFormDraft("form")`.
     Use `panelAddress(path, state)` for flat named URL query parameters (never mark dialog/edit toggles with
     `deepLink: true`), `<sdk-*>` tags, `v-sdk-*` directives, `--sdk-*` tokens, `usePanelOutput` / `usePanelOutputs` for
     read-only component outputs, and `usePanelContext().notify()`. Never read raw business record fields in the panel,
     never compute business calculations in panel/component code, never call `fetch`/`XMLHttpRequest`, and never write
     `el-*` tags, `--el-*` tokens, `v-loading`, or `element-plus` imports.
3. Run `panel check <workspace directory>` to validate the panel source, declarations, and references.
4. Keep the source commit, preview it in Application Builder, and use the page to publish after user confirmation.

Create short members from the reads listed by `panel type`. For views backed by an existing projection, reuse its
registered `target.projectionId`.

| Command | Result |
| --- | --- |
| `sdk read docs/components.md` | Compact grouped overview of panel-usable components (one line each, linking to per-component single pages) |
| `sdk read docs/components/<Name>.md` | Full single-page reference for one component (data ports, configuration, expanded types, outputs, slots, events, and this release's published style parts) |
| `sdk read docs/components/ui-primitives.md`, `docs/components/theme-tokens.md` | `<sdk-*>` UI primitives, `v-sdk-*` directives, and `--sdk-*` theme tokens |
| `sdk read components.json` | The same current SDK's machine-readable component, UI primitive (`uiPrimitives`, `uiDirectives`) and theme token (`themeTokens`) catalogue |
| `sdk icons` | Icon choices for applications from the current SDK |
| `component list` | List visible domain-registered components in the current domain |
| `component read <id>` | Read one domain-registered component's declaration, source and current revision |
| `component register <directory> [--revision <number>]` | Register (create) or update (with `--revision`) a single domain component from `component.json`, `component.html` and optional `component.mjs`. First registration requires `publicationAccess` in `component.json` |
| `panel type <type-id> [--read <name>]` | Read signature with its result schema. With no filter, list the type's reads and operations. |
| `panel type --all` | The visible author type table as JSON, for offline checks |
| `panel delete application\|panel <id>` | Delete a trial application or panel through its owner |
| `panel projections [--q <text>] [--component <componentId>] [--object-type <typeId>] [--scope all\|mine\|shared] [--sort updated\|name] [--limit <n>] [--cursor <token>]` | Search and filter authorized projections across the full visible catalogue before paging, by keyword, component ID, and bound object type |
| `panel projection <id>`, `panel get <id>` | Authorized current projection or panel, including its revision |
| `panel applications`, `panel uses <applicationId>` | Java navigation catalog and visible use relations |
| `panel scaffold <type> <new directory> [--id <application id>] [--operation <id>] [--batch <id>]` | Draft an application with catalog and detail panels from the type table. Select single and batch buttons by owner operation ID. The returned `entry` is the catalog path. |
| `panel check <application-root> [--sdk-dir <release directory>]` | Check application source using the current SDK and resolve registered references using the author's access. With an installed release directory, check offline and list unresolved references. |

### Custom components

Use official SDK components and `config` first. For first registration, set `publicationAccess` in `component.json` to `{"kind":"domain"}` or `{"kind":"policy","policyId":"..."}` (omit `publicationAccess` on `--revision <n>` updates). When a dedicated custom component is truly needed, register a single domain component with `node "$SKILL/scripts/ontomato.mjs" component register <directory>` (which assigns `domain-component:<uuid>` into `component.json`, inspectable via `component list` / `component read <id>`). Declare it under `manifest.components` in `panel.json` and place it directly inside an official component's Vue slot (see the [end-to-end Vue slots, built-in row actions, and domain component example](references/panel-authoring/recipes/list-slots-and-row-operations.md)).
Third-party component package installation is not currently available to authors (`sdk package <name>` is read-only inspection only; there is no author package upload endpoint).

**`component.json` contract highlights** (no top-level `description`, no `declaration.visibility`):
- Top-level accepts `name`, `publicationAccess` (required on create only), and `declaration`. Source HTML (`component.html`) and optional module (`component.mjs`) are read from files in the directory.
- `declaration` requires `role` (`"presentation" | "input" | "action"`), `meaning`, and `ports` (`{ "props": [], "events": [], "slots": [] }`). `componentId` is assigned on create and required on update.
- `config`, `operations`, and optional `bindsElement` are arrays (`[]` when empty — never `{}`).
- `data`, `inputs`, `outputs`, and optional `readOnlyOutputs` are maps (`{}` allowed when empty). Omit `data` to make the component slot-only (`manifest.components`); keep `data` (at least `{}`) when registered as a standalone projection component.
- Every `data.<key>.results` entry must use an actual result ID from `panel type <type-id>` (for example `"panelRecord"`, `"panelRecordList"`, `"panelRecordQuery"`, `"panelRecordForm"`, `"panelGroupCounts"`, `"panelMetrics"` — never invented names).

```json
{
  "name": "ExampleBadge",
  "publicationAccess": { "kind": "domain" },
  "declaration": {
    "role": "presentation",
    "meaning": "Display a single formatted status badge",
    "config": [],
    "inputs": {},
    "outputs": {},
    "readOnlyOutputs": {},
    "operations": [],
    "ports": { "props": [], "events": [], "slots": [] }
  }
}
```

## Application source

Use the same tree for a platform project and for local authoring with this skill. Start from one of the
[application templates](references/templates/README.md) or from `panel scaffold`.

```text
application.json
panels/
  <panelId>/
    panel.json
    panel.html
    panel.mjs     # optional
    panel.css     # optional, when the definition has a separate stylesheet
    recipes.md    # optional
projections/
  <projectionId>.json
assets/
  <image-or-video-files>
```

- `application.json` contains the complete application definition. `declaration` contains localized `names`
  and `descriptions`, `icon` (choose with `sdk icons`, e.g. `"app-window"` — `"chat"` and `"settings"` are platform-only) and `groups`. `entry` contains **only** `path` and `renderer: "panels"` — never write `entry.home` or `entryKey` (the platform derives `entry.home` from admitted `panelUses`). Keep `panelUses`, and preserve `allowStandalone`, `framePanelId`,
  `theme` (theme overrides) and `delivery` whenever present. The host supplies the application ID from the
  project identity. Retain all declared values, including translations, so a source round trip preserves the definition.
- A panel's directory name is its ID. In an application tree, `panels/<panelId>/panel.json` requires `name`, `description`, `visibility` (`"private"` or `"domain"`, never `publicationAccess`), and `manifest`, plus optional `template`, `theme` and `content.messages`. HTML, module, stylesheet and recipes
  travel as source files. In legacy single-panel registration material (`panel.json` + `registration.json`), `name`, `description`, and `visibility` belong in `registration.json` instead of `panel.json`. In an application tree, `manifest.members` places a formal projection with
  `target: { projectionId: "…" }` or places a panel by ID. The short inline member syntax is only for platform
  built-in panels and legacy single-panel registration material. Use the
  [member field reference](references/panel-authoring/FIELDS.md) for bindings.
- Each owned projection has its registered definition in `projections/<projectionId>.json`, including its
  component, owner reads and operations, and input and output declarations as applicable. Place it by ID in the
  panel manifest. Use `panel projection <id>` to inspect an existing definition. The directory has no files
  when the application owns no projections.
- Each panel and projection belongs to one application's source. A consuming application keeps the shared
  panel's ID in `panelUses`. A panel that consumes a shared projection uses its registered projection ID.
  Keep shared source files in the owner application's tree so its commits govern changes.

### Application static assets

Put images and video clips owned by the application under `assets/` at the application source root. There is no
second asset manifest: the files in that directory are the manifest. This first version accepts only PNG, JPEG,
WebP, GIF and WebM; SVG remains inline markup, and other types such as MP4 or fonts are added only when a real
application needs them. Files must be non-empty, match their extension and bytes, and stay within the workspace
limits of 8 MiB per file and 20 MiB per application source.

Reference an asset only as a literal `app-asset:assets/<path>` in static markup or CSS:

- HTML `src` and `poster` attributes;
- HTML `srcset` entries;
- `url(...)` in an inline `style` attribute, a `<style>` element in `panel.html`, or the separate `panel.css`.

Do not construct the address in panel script at runtime: this version does not support dynamically concatenated
references. The publish-time checker and the panel runtime use the same scanner. A reference to a missing file,
an unsupported type, or oversized content fails publication with the file and reference location. When another
application reuses the panel, that consuming application must provide the same `assets/<path>` file or its
registration check fails.

Publishing and rollback replace the application's asset set as one release unit. The panel host resolves the
literal before mounting the panel and releases the in-memory object URL when the panel unmounts. Asset bytes are
read under the same application entry admission as the panel; do not link to their API path directly.

Each panel use has `id`, `pageKey`, `panelId` and `path`. Keep `id` stable when renaming or moving an entry
and keep the page key unique in the domain. Give every use localized `names`: it is the entry's name wherever the platform shows it — the menu, the page title, and permission policies. Set `inMenu: false` on a use that should not appear in the application menu, such as a detail page. On first publication, set
`initialOpenEntryIds` to the IDs that domain members should be able to enter. An empty array starts the application
with restricted entries. Choose the icon with `sdk icons`. For legacy single-panel `registration.json` files: application `create` requires `entry`, `panelUses`, `declaration`, and `initialOpenEntryIds`; application `update` accepts only `entry`, `panelUses`, and optional `framePanelId`, `theme`, `delivery`, and partial `declaration` (`names`, `descriptions`, `icon`, `allowStandalone` — no `initialOpenEntryIds` and no `groups`).

### Check, preview, and publish

Run `panel check <application-root>` to check the source and its bindings, including static asset paths, types,
sizes and references. The checker resolves owned
definitions from the tree and shared references under the author's platform access. With `--sdk-dir` it
checks offline and reports references it could not resolve in `unchecked`. Use `--type-table` to also check
operations against the owner's declarations. The component page's **Configuration** section and the component's
`config` in `components.json` show the same camelCase keys that `panel check` accepts. If a check reports an
unpublished key, use the spelling listed under `documented config keys` in the error.

Review the candidate in Application Builder and retain the source commit. Use the page's registered Publish
operation to apply the commit. If the platform reports drift, use the registered Sync operation and resolve
any merge conflicts in source before publishing. The agent may request Publish or Sync under section 2.4.2.
The page submits the operation after the user confirms. Open the declared entry after publishing to verify the
result.

The checker can also read old single-panel roots containing `panel.json` and `panel.html`, with optional
`panel.mjs`, `panel.css`, `recipes.md` and legacy registration material. Use this mode for existing sources.
New apps and templates use the application tree above (`application.json` + `panels/`), which can hold multiple panels.
In legacy mode, one `registration.json` can register only one panel (`Workspace registration requires exactly one panel
in the registration material`), single-panel `panel check` on a panel that nests another panel requires that child panel
to already exist on the platform (or in an application tree, otherwise `panel <id> was not found in the material or on
the platform`), and `mode: "update"` on an existing panel or projection requires fetching and supplying its positive
current owner `revision` via `panel get` / `panel projection` (`Update requires a positive current owner revision` /
`revision conflict`). See [register-and-open.md](references/panel-authoring/recipes/register-and-open.md).

For built-in panel checks, see [platform development](references/platform-development.md#check-built-in-panels).

## Discover and save business capabilities

| Command | Result |
| --- | --- |
| `dataset-desc`, `classes` | Current domain and available object classes |
| `schema <class> ...`, `relationships <class> ...` | Technical attributes, types and actual relationship mappings |
| `distinct-values <class> <attribute> [--like <pattern>] [--limit <n>]` | Live values of one attribute, under the current user's permissions |
| `execute-dsl <json or @file>` | Query live data under the current user's permissions using the DSL section of the ontology-query skill |
| `function list [<filter json or @file>]` | Full Function definitions; optional `operation` and `className` filters |
| `function get <id>`, `function save <definition>`, `function delete <id>` | Read, save or delete a Function; save returns its definition including ID |
| `metric-view find <class> [<question>]`, `action find <class> [<question>]` | Published interfaces related to the object |
| `metric-view get <id>`, `action get <id>` | Full definition with the Function and its parameters |
| `metric-view context`, `action context` | Authorized ontology, knowledge and the owner's current authoring guide |
| `metric-view generate [--save] <definition JSON or @file>` | Test the complete query package and its bindings, then return the owner-accepted definition |
| `metric-view save <definition>`, `action save <definition>` | Save once and return the saved definition, including new IDs (Action save returns immediately as `PENDING_REVIEW` and generates its code explanation in the background) |
| `action trial <id> [--sample <JSON or @file>] [--parameters <JSON or @file>]` | Run the saved Action in a single-call isolated data sandbox (`POST /action/trial`) and record the trial receipt for the current canonical digest |
| `action publish <id>` | Publish through the owner (`POST /action/setStatus`) once both the current code explanation and a passed trial for the current digest are present |
| `metric-view publish <id>` | Read the definition, set `status` to `PUBLISHED`, save and read it back |
| `metric-view delete <id>`, `action delete <id>` | Delete the interface |

Prefer an existing interface. To create one, read `context` for its kind and write the definition yourself.

For a MetricView, embed an `OPERATION_READ` Function with `files` and top-level `parameters`. When editing, start from `metric-view get` and carry the actual bindings you intend to keep. Run `metric-view generate` with that definition so Java tests the query package and bindings; pass `--save` only when authorized to persist the accepted definition.

For an Action, embed an `OPERATION_WRITE` Function with the Python protocol and explicit typed parameters described by the owner, and follow the single three-step lifecycle (`save` → `trial` → `publish`):

1. **Save draft (`action save`)**: saves immediately as `PENDING_REVIEW` without requiring a trial and generates the code explanation in the background. Omit `id` when creating; pass `id` only when updating an existing draft. Never publish by setting `status: "PUBLISHED"` through `/action/save`.
2. **Sandbox trial (`action trial`)**: single external trial entry (`POST /action/trial`) for an already saved Action. Supply `--sample` (`{objDatas, relDatas, vectorDatas}`) with sample rows for the target class and any classes the Action reads or writes, plus `--parameters` for runtime inputs; omitting `--sample` defaults to an empty sample (allowed for pure computation, refuses any data read/write and never touches live data). The server opens an isolated business-database sandbox, loads the sample, validates preconditions, executes the Action, records the receipt against the canonical digest `(domainId, codeHash, target {className, keyParameter}, parameters [{name, type, classNames}])`, and closes the sandbox automatically. Changing code, target class/key parameter, or parameter declaration invalidates prior trials and requires re-running `action trial`; changing only trial parameter values does not. Common trial refusals: `ACTION_NOT_FOUND`, `ACTION_TRIAL_INVALID`, `ACTION_TRIAL_FORBIDDEN`, `ACTION_TRIAL_SANDBOX_UNAVAILABLE`.
3. **Publish gate (`action publish <id>`)**: check `action get <id>` for non-empty `codeSegments` matching the current `codeHash` and `trialStatus === "passed"` (`queryById` / `queryList` also return `trialStatusLabel`, `lastTrialAt`, `lastTrialError`, `publishBlockedCode`, `publishBlockedReason`). If the explanation is still pending, wait briefly or run `action re-explain --missing --id <id>`. Publishing checks the explanation first (`ACTION_EXPLANATION_REQUIRED`) and then the latest trial for the current digest (`ACTION_TRIAL_REQUIRED` when never run or stale after edits; `ACTION_TRIAL_FAILED` when the latest trial failed).

In an App Builder conversation, MetricView authoring and `action context` use the current run callback. In the standalone suite, `metric-view generate` opens and closes its authoring window with the current user's credentials; each authoring run prepares its own isolated sandbox for tests. Action `save`, `trial`, and `publish` use the same owner endpoints identically inside and outside the platform.

A definition without an ID creates an asset; with an ID it updates that asset. Use the returned ID, never a same-name search. A MetricView's `bindings` belong to that metric: omit them to preserve existing bindings, use `[]` to remove them. The retired GENERAL/STATIC `type` field is not accepted.

`metric-view execute <id> [<parameter JSON>] [--binding <id>]` reads data. `action execute <id> [<parameter JSON>] [--file <path> ...]` performs the business write; execute only within the authorized scope. Supply parameter values by the names in `function.parameters`. A binding supplies its saved values. Action files use multipart uploads. A vector parameter uses `{className, attrName, text, fileId, uploadFile}` as applicable; `uploadFile` is the zero-based file position.

Actions that orchestrate Praxis use the `praxis_*` helpers from `query_runtime`. The Action runtime supplies
`ONTOMATO_PRAXIS_URL` and a server-only `ONTOMATO_CALLER_TK` for the current human caller. Do not add the token to
`function.parameters`, print it, write it to an ontology object, or return it from an Action. The helpers cover Runs,
assignments, decisions, inbox/candidates, and Case reads/writes through the product `/api/praxis` boundary. Read
[Praxis helper contracts](references/praxis-helpers.md) for the minimum input and result shapes, plus the idempotent
Run lookup pattern.

## Agent delegation

In a platform conversation, use the native `agent` tool or `node "$SKILL/scripts/ontomato.mjs" agent <command>`.
The script uses the current run's authority, with the same preview restrictions as the native tool.

## Command input and failure contract (5.0)

Positional names, IDs, paths, questions and descriptions are strings. Arguments shown without brackets are required; bracketed arguments are optional. JSON input is parsed once, without converting a JSON string to an object or taking the first member of an array. A missing field or wrong type fails with the owner's field name and correction; the command exits nonzero and preserves that message. An import can report per-item success/failure; check its `failures`, not just the HTTP status.

| Commands | JSON/body types and defaults |
| --- | --- |
| `schema`, `relationships` | At least one class name, sent as `classNames: string[]`. |
| `execute-dsl` | Required DSL JSON, using the DSL endpoint's documented syntax. |
| `function list/get/save/delete` | list filter defaults to `{}`; get/delete require an ID. save requires a Function object; READ and WRITE use `files` and top-level `parameters`. A read Function can submit a single parameterless DSL JSON file. Other Functions use a protocol-v2 `main.py`. Parameter names/types/descriptions must have their declared JSON types. No boolean parameter type is added. |
| `metric-view generate` | Required authored MetricView definition JSON. Use `metric-view generate --save` to persist a tested MetricView. |
| `action trial` | Required saved Action `<id>`, optional `--sample <JSON or @file>` (defaults to empty sample, pure computation only) and optional `--parameters <JSON or @file>`. Calls `POST /action/trial` and exits non-zero if `passed === false`. |
| `action` / `metric-view` `find/get/save/publish/delete` | find requires a class, optional question defaults to omitted. get/publish/delete require ID. save takes the full definition object, with the embedded Function. Action save returns immediately as `PENDING_REVIEW` and generates its code explanation in the background; `action publish` requires both a current explanation (`ACTION_EXPLANATION_REQUIRED`) and a passed trial for the current digest (`ACTION_TRIAL_REQUIRED` / `ACTION_TRIAL_FAILED`). Confirm `codeSegments` and `trialStatus: "passed"` via `action get <id>` before publishing through `/action/setStatus`. MetricView publish retains its definition-save path. |
| `action` / `metric-view` `execute` | Required ID; JSON parameters default to `{}` only for zero-parameter assets. Every declared key must be present. Explicit null is accepted; `""` and `0` are preserved. Missing keys fail with `Missing parameter: <name>`. MetricView `--binding` supplies its complete saved parameter object and cannot be overridden. |
| `action re-explain` | Optional repeated IDs; `--missing` defaults false. Results identify individual failures. |
| `sdk current/read` | current has no body. read requires one file path relative to the current SDK release. |
| `component list/read/register` | list takes no arguments; read requires one `domain-component:<uuid>` ID; register requires a directory with `component.json`, `component.html` and optional `component.mjs`, plus `--revision <n>` when updating an existing component. |
| `panel check` | Requires an authoring directory. For a legacy root `--material` supplies registration JSON. `--sdk-dir` selects an installed SDK release for offline checks. The command reports structural errors, third-party UI/token violations (`el-*`, `v-loading`, `--el-*`, `element-plus`), and unresolved projection or `manifest.components` references without writing to the platform. |
| `workspace list/commits/sessions/tree` | Optional page/query JSON defaults to `{}`. IDs are required except for list. Page/query fields are checked by the workspace HTTP schema. |
| `workspace create/get/rename/delete/content/diff/restore` | Required string positional arguments listed above; content's omitted commit reads the working tree. No body defaults invent missing IDs or commits. |
| `workspace import` | Use a workspace ID, directory and explicit commit message to import a panel source tree. |


The platform injects the Python helper module when it executes a generated Action; it is not a file in this skill package. Read the Python protocol and helpers with `action context`; execute through the Action authoring or business API. Write helpers take object dictionaries and arrays of dictionaries. A where is a nonempty condition object, never a list; invalid conditions fail before object queries or vector/file cleanup. `appendVector`/`updateVector` require nonempty text; with fileBase64 omitted or null, Java explicitly stores that text as a UTF-8 attachment. With fileBase64 supplied, it must be base64 file bytes; text remains required for embedding. There is no empty-file fallback when both are missing.

## Verifying actions and previews

Application and panel previews, and this conversation, read live data under the current user's permissions and never write business data. Writing formal business data and starting or advancing a formal run are refused with 「预览里不执行写操作，动作的对错用动作试跑验」 (`PREVIEW_WRITE_FORBIDDEN`): executing an Action (`action execute`, or a page or panel operation that runs one), running any trigger now, starting a workflow run or advancing, approving, reassigning or changing the case of one, and writing live objects or vectors. Stopping runs, deleting conversations and workspaces, cancelling a pending page operation and ops test runs are not refused. A conversation opened from a preview, and any agent you delegate to, run as the preview too: they read live data, and what they run is refused the same way. Building is not refused: saving, publishing and deleting definitions (Actions, Functions, MetricViews, panels, applications, triggers) and workspace files are checked against your permissions as usual. Verify an Action's behavior with `action trial` instead: it runs the saved Action once in an isolated business-database sandbox against a sample you supply, records the receipt, and closes the sandbox automatically.

A trial sample uses the complete envelope below: `objDatas` contains groups of `{className, rows}`; each row is an object dictionary with its primary key and enabled attributes. `relDatas` and `vectorDatas` may be empty arrays. Use technical class and field names from `schema`; replace the example class and attributes to match the current ontology.

```json
{
  "objDatas": [{
    "className": "celestial_body",
    "rows": [
      {"id": "e2e-body-1", "name": "Sample A", "description": "Original A"},
      {"id": "e2e-body-2", "name": "Sample B", "description": "Original B"},
      {"id": "e2e-body-3", "name": "Sample C", "description": "Original C"}
    ]
  }],
  "relDatas": [],
  "vectorDatas": []
}
```

Vector sample entries use `{className, objectId, attrName, text}` with inline text. Authoring-run tests (`metric-view generate`, `action context` flows) prepare their own per-run sandbox the same way; no workspace test context exists to start, inspect or stop. `execute-dsl` and `distinct-values` read live data directly. An agent you delegate to in a preview runs as the preview and within your classes; it cannot dispatch live work. Verify live behavior in the registered panel under the intended user permissions.
