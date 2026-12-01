# Open the page composer and inline conversation entries

Platform conversation shell chrome (`AgentShell`, sidebar history column, dockable page shell) belongs to the platform
host — never import `@ontomato/sdk/chat` in `panel.mjs` (direct panels allow only `vue` and `@ontomato/sdk/panel`).
Inside a registered panel, choose between two official projection members:

- **Embedded multi-turn chat (`AgentChat`).** Place a formal projection with the registered conversation reads
  and operations. The selected agent is the target for session creation. The selected session is the target for
  history, live replies, task cards and conversation actions. The reader's current application entry determines
  which agents are available. Set `"pageComposer": "none"` on any application entry hosting `AgentChat` so the
  page has one composer. Enable `config.resultActions` when the application offers the built-in PDF, dashboard,
  and PPT follow-up actions; the component keeps host artifact actions when the panel supplies no custom
  `#artifact-actions` slot. For all six data bindings and four operations, see the
  [conversation workbench example](conversation-workbench.md#application-tree-skeleton) and `sdk read docs/components/AgentChat.md`.
- **Button entry (`ConversationEntry`, `presentation="button"`, default):** Add a `ConversationEntry` projection when the page needs a button
  that opens the composer with a specific agent (`agent: "page-default"`, `{ "kind": "id", "id": "<agentId>" }`, or
  `{ "kind": "preset", "agentKind": "<kind>" }`) and an optional opening line (`prefill` or multi-locale `prefillKey`
  in `content.messages`). The reader still sends the message.
- **Inline composer (`ConversationEntry`, `presentation="inline"`):** When a page itself serves as a conversation entry (such as a workspace
  home), place a `ConversationEntry` member pointing to the target agent with `presentation="inline"` (supporting
  `placeholderKey`, `minLines`, `attachPage`, and `@sent`) and set `"pageComposer": "none"` on
  that entry in `panelUses` so the host hides the bottom floating composer. While mounted, the inline
  `ConversationEntry` also serves sibling `ConversationEntry` buttons on the same page; submitting enters the platform
  conversation shell with that agent.

```json
// panel.json (manifest.members)
{
  "askAssistant": {
    "component": "ConversationEntry",
    "agent": { "kind": "id", "id": "<agent-uuid>" },
    "prefillKey": "chat.opening"
  }
}
```

```html
<!-- panel.html -->
<projection slot="askAssistant" presentation="inline" placeholder-key="chat.placeholder" :min-lines="3"></projection>
```

```json
// application.json (panelUses[] entry)
{
  "id": "home",
  "pageKey": "home",
  "panelId": "<panel-id>",
  "path": "/applications/app-my-app/home",
  "pageComposer": "none",
  "access": { "kind": "domain-member" },
  "names": { "en": "Home", "zh-CN": "首页" }
}
```

For an entry that places a full AgentChat, bind the optional `draft` input and output to one nonpersistent string state field. An application can write link text there to prefill the composer. For a Stop control elsewhere on that page, pass the chat's read-only `cancelRunId` to its registered `cancel` operation when the output has a value. [Conversation workbench](conversation-workbench.md#draft-text-and-an-external-stop-button)

A page that shows the current conversation agent in its own header can read the registered `AgentPicker` member's read-only `selectedAgentDisplay`. Use the name and icon only when its ID matches the current conversation's selected agent. Clear the display when the output is null. Keep page-specific candidates and the `agentTarget` reference in their existing bindings. [Conversation workbench](conversation-workbench.md#composition)
