# Panel controls and platform guardrails

- **Allowed imports in `panel.mjs`.** Only `vue` and `@ontomato/sdk/panel` (`mountPanel`, `usePanelContext`,
  `usePanelFormDraft`, `usePanelBack`, `usePanelNarrow`, `usePanelOutput`, `usePanelOperation`, `savePanelFile`,
  `appIcon`). Never import `element-plus` or any third-party UI library, and never write `<el-*>` tags, `v-loading`,
  or `--el-*` CSS tokens.
- **Overlays & notifications.** Use `<sdk-dialog>` / `<sdk-drawer>` for modal/drawer overlays (such as centered create
  forms). The SDK guards close-button, backdrop, Escape and `handleClose()` requests. Discard affects only dirty
  forms inside the overlay. For an `ObjectForm` with dialog Back handling, bind `:model-value` one way and use
  `:before-close` to call `done()` only when `await dialogBack.back()` succeeds. Drive a custom footer Save with
  `usePanelFormDraft`. See the [dialog recipe](../../management-pages.md#guard-a-form-dialog).
- **Native panel CSS.** The host wraps panel `<style>` / `panel.css` in native browser
  `@scope ([data-panel-instance="..."]) to ([data-panel-instance])`, so rules apply only to this panel instance
  (including its `[data-panel-overlay-root][data-panel-instance]` `SdkPopover`, `SdkDialog`, and `SdkDrawer` overlays)
  and stop at any nested panel boundary. Use ordinary descendant selectors such as `.wrap .sdk-owner-form` or
  `[data-member="history"] .sdk-object-list-card`. Omit Vue SFC selectors `:deep` and `::v-deep`.

## Override official component appearance with panel CSS

Follow three rules when adjusting how an official component looks in your application:

1. **Override appearance with CSS and theme tokens — do not ask the platform for an appearance `config` knob.**
   Appearance covers size, spacing, colors, borders, radii, alignment/arrangement, and showing or hiding a built-in part.
2. **Reserve `config` for behavior and data.** `config` controls what clicking does, which data or fields are read and
   presented, and who can act. Hiding a built-in button is appearance (use CSS); making a disallowed or unavailable
   action clickable is behavior/authorization (never bypass with CSS).
3. **Prefer this release's published part names.** Each component's page (`sdk read docs/components/<Name>.md`) and
   `components.json` list the style part class names published in this SDK release. Prefer those published names when
   targeting internal parts; unlisted internal classes may also be styled, as implementation details of the current
   release. Always scope overrides under a panel container class or `[data-member="<slot>"]` so the rule affects only
   the intended member and matches or beats component scoped styles.

### Examples

```css
/* 1. Hide a built-in button (e.g. hide AgentChat's built-in New chat button when the page has its own) */
[data-member="chat"] .sdk-agent-chat-header-actions > .sdk-agent-chat-btn {
  display: none;
}

/* 2. Adjust card height in an ObjectList */
[data-member="history"] .sdk-object-list-card {
  min-height: 0;
  padding: 12px 16px;
}

/* 3. Change the primary color for a panel region (or set in application.json / panel.json `theme`) */
.brand-surface {
  --sdk-color-primary: #5f4bff;
}
```

To change the primary color for the whole application or panel (including overlays and dark mode), set the overridable
`--sdk-*` tokens in `application.json` or `panel.json` `theme` (`sdk read docs/components/theme-tokens.md`):

```json
{
  "theme": {
    "light": { "--sdk-color-primary": "#5f4bff" },
    "dark": { "--sdk-color-primary": "#8b7bff" }
  }
}
```

## Pick items to add with PickerDialog

Do not hand-write a modal picker dialog. Declare a `PickerDialog` member bound to the candidate owner read
(`data.options` or `data.rows`) and bind `state.open` (boolean, `deepLink: false`) and `state.selected` (string
primary-key list, `deepLink: false`):

```json
{
  "manifest": {
    "state": {
      "addMembersOpen": { "type": { "kind": "scalar", "type": "boolean" }, "default": false, "deepLink": false },
      "pickedMembers": { "type": { "kind": "list", "items": { "kind": "scalar", "type": "string" } }, "default": [], "deepLink": false }
    },
    "members": {
      "memberPicker": {
        "component": "PickerDialog",
        "type": "platform:User",
        "data": { "options": "options" },
        "state": { "open": "addMembersOpen", "selected": "pickedMembers" },
        "config": {
          "titleKey": "role.addMembersTitle",
          "confirmLabelKey": "role.addMembersConfirm"
        }
      }
    }
  }
}
```

```html
<projection slot="memberPicker" @confirm="onMembersConfirmed">
  <template #extra>
    <!-- Optional placement-specific controls backed by the panel's own state -->
  </template>
</projection>
```

- **Automatic search:** complete owner lists filter locally with zero extra requests; truncated reads (`total > loaded`,
  `hasMore`, or `nextCursor`) send `keyword` (or `search` on `rows`) to the owner and display the narrow-results notice.
- **Agent parity (standard 2.4.2):** `open` and `selected` are public panel states that agents can inspect and update.
  When confirming invokes an owner write (such as adding role members or policies), call a registered panel operation
  whose parameter reads from `selected` (`usePanelOperation` / `OperationButton`) so human confirm and agent
  `page_action` execute the same operation — `PickerDialog` never calls owners directly. When confirming updates a form
  field (such as agent skills), agents fill the form directly via `fill_form` without opening the dialog.
