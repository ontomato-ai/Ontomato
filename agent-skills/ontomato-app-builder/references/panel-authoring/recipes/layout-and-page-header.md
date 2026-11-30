# Layout, `<page-header>`, and container responsiveness

- **Host content box.** Every entry (full page or beside a conversation) receives a content box with no host page
  header, host padding, or outer card frame. Style outer gutter and layout directly in your panel CSS (for example
  `padding: var(--spacing-lg) var(--page-gutter) var(--page-content-gap)`). The platform floats the page composer above
  the viewport without consuming your content box — do not reserve extra bottom padding for it.
- **Container-driven responsiveness.** Prefer container-relative sizing and CSS `@container` rather than
  `window.innerWidth` or viewport units (`vh`/`vw`/`dvh`) so the same code works full-page, embedded in another panel,
  and beside a conversation. When the container has no definite height, grow naturally with content; when it has a
  definite height, either grow and let the outer container scroll or fill the container and scroll the needed sub-region.
- **Projection member boxes & component appearance.** Every `<projection>` renders inside the platform's
  `.sdk-panel-member[data-member="<slot>"]` wrapper. That wrapper is part of the panel's own layout: when a member must
  fill a definite-height grid or flex cell, constrain the wrapper explicitly (for example
  `.chat-column > .sdk-panel-member { height: 100%; min-height: 0; }`). Without that declaration the member box grows
  with its content; the component inside cannot infer the cell height for you. To adjust an official component's visual
  appearance (size, spacing, colors, arrangement, or hiding a built-in part), write scoped panel CSS targeting
  `[data-member="<slot>"]` and the component's published part names from `docs/components/<Name>.md` (or override
  `--sdk-*` theme tokens) rather than asking for appearance `config` options; see
  [Override official component appearance with panel CSS](controls-and-guardrails.md#override-official-component-appearance-with-panel-css).
- **Reuse SDK layout components when they fit.** Use `<two-pane-layout>` (`sdk read docs/components/TwoPaneLayout.md`)
  for master-detail split panes with built-in narrow-screen detail switching and back handling (or `<workbench-layout>`
  for workbench shells); use normal HTML, CSS grid/flex, and Vue for other layouts. Start from a matching
  [page template](../../templates/README.md).
- **Button classification (Rule 2):**
  1. **Local UI interaction only** (open/close a create dialog, switch tabs/view modes, navigate, go back, discard
     unsaved draft): write `<sdk-button>` directly in `panel.html` without registering a projection.
  2. **Direct business write** (delete, approve, publish, run task, disable): place an `OperationButton` projection, an
     `ObjectList` `config.rowActions` item, or an `ObjectHeader` `operations` item calling a declared member binding.
  3. **Form save / discard**: use `ObjectForm`'s own bar (`config.actions: "footer" | "create-only"`) or wire the form
     member to `<page-header :draft="usePanelFormDraft('form')">` (so both save and discard operate on the exact same
     form member without creating a separate save projection).
- **Pure presentational `<page-header>`.** Place `<page-header>` at the top of `panel.html` when the page needs a
  header (omit it for headerless pages):
  - `title` (string) or `#title` slot (for example `<projection slot="headerTitle"></projection>` using `ObjectHeader`)
  - For a single-line `ObjectHeader` inside `#title`, set `config.subtitle: ""` (and `config.statusField` when the
    owner type declares a status field), pass the value the page holds as `:values="{ fallbackTitle: selectedKey }"`
    and place descriptive content in `#description` with `TypedValue`. A value that never changes belongs in the
    member's `config` instead; no other attribute on `<Projection>` configures the component, and a value written in
    both places is an offline-check error.
  - optional `back-label` + `@back` (wired to `navigateBack(CATALOG_PATH)` on detail entries or `usePanelBack` for panel-local views)
  - Always declare `<template #actions>` for custom actions and put visibility conditions inside. Unmount actions that
    are unavailable in the current view or mode with `v-if` (or gate them with `usePanelOperation(..., { available })`)
    so inactive entries do not remain registered for `page_action`. Use `v-show` only in the specific case where a
    valid, currently actionable delete button must stay mounted across `letGo` clearing `selected` until its `@done`
    receipt navigates (or handle post-delete navigation in `usePanelOperation`'s `onSettled` callback).
  - `:draft="formDraft"` wired to `usePanelFormDraft("form")` for automatic Save, Discard, and unsaved-changes feedback

```html
<page-header :title="selectedTitle" :back-label="t('detail.back')" :draft="formDraft" @back="goBack">
  <template #actions>
    <!-- Unmount mode-invalid actions with v-if; use v-show only when keeping an active delete mounted until @done navigates. -->
    <projection v-if="deleteAllowed" v-show="selectedKey && ready" slot="remove" @done="onRemoveDone"></projection>
  </template>
</page-header>
```

```js
import { mountPanel, usePanelContext, usePanelFormDraft } from "@ontomato/sdk/panel";

await mountPanel({
  setup() {
    const { navigateBack } = usePanelContext();
    const formDraft = usePanelFormDraft("form");
    // Steps back to the in-platform previous page when available, else falls back to CATALOG_PATH, with unified unsaved-changes guard.
    const goBack = () => navigateBack(CATALOG_PATH);
    return { formDraft, goBack };
  },
});
```

- **Full-width catalog → full-width detail.** Put the catalog in the application menu
  and give the detail page its own named entry with `inMenu: false`. Clicking a row (`@choose`) builds a
  flat URL with `panelAddress(DETAIL_PATH, { selected: item.primaryKey })` from `@ontomato/sdk/panel` and calls
  `navigate(address)`. Put New in the catalog header's top-right actions, open a centered dialog for required fields,
  and use the saved identity to open the detail entry. Back calls `navigateBack(CATALOG_PATH)`; the host returns to
  the in-platform previous page when available (falling back to `CATALOG_PATH` on direct open) and refreshes the list
  on return.
