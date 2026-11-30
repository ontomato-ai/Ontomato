import { afterEach, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, inject, nextTick, ref, type App } from "vue";
import ShellPagePane from "../components/ShellPagePane.vue";
import { pagePaneElementKey, shellContextKey, type ShellContext } from "../context";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

it("offers only the layout switch that applies to the current view", async () => {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const view = ref<"side" | "full">("side");
  app = createApp({ render: () => h(ShellPagePane, {
    feature: { id: "panel", label: "Workspace", icon: "pages", availability: "page", withConversation: true },
    view: view.value,
    busy: false,
    sending: false,
    disabled: false,
    onExpand: () => { view.value = "full"; },
    onCollapse: () => { view.value = "side"; },
  }) });
  app.provide(shellContextKey, {
    labels: ref({ expand: "Expand page", collapse: "Show beside chat", close: "Close" }),
    questions: { pending: ref([]), sending: ref(false), view: { skipped: [] } },
  } as unknown as ShellContext);
  app.mount(root);

  root.querySelector<HTMLButtonElement>('button[aria-label="Expand page"]')!.click();
  await nextTick();
  expect(root.querySelector('button[aria-label="Expand page"]')).toBeNull();
  root.querySelector<HTMLButtonElement>('button[aria-label="Show beside chat"]')!.click();
  await nextTick();
  expect(root.querySelector('button[aria-label="Show beside chat"]')).toBeNull();
  expect(root.querySelector('button[aria-label="Expand page"]')).not.toBeNull();
});


it("names the page in its default header", async () => {
  const root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp({ render: () => h(ShellPagePane, {
    feature: { id: "panel", label: "Workspace", icon: "pages", availability: "page", withConversation: true },
    view: "side",
    busy: false,
    sending: false,
    disabled: false,
  }) });
  app.provide(shellContextKey, { labels: ref({ expand: "Expand", close: "Close" }) } as unknown as ShellContext);
  app.mount(root);
  await nextTick();

  expect(root.querySelector(".pane-title")?.textContent).toBe("Workspace");
});

/** A page beside the conversation, with the window at happy-dom's 1024px: the side is 430px, at most 717px, at least 360px. */
async function sidePane() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const onExpand = vi.fn();
  const onClose = vi.fn();
  app = createApp({
    render: () =>
      h(ShellPagePane, {
        feature: { id: "panel", label: "Workspace", icon: "pages", availability: "page", withConversation: true },
        view: "side",
        busy: false,
        sending: false,
        disabled: false,
        onExpand,
        onClose,
      }),
  });
  app.provide(shellContextKey, { labels: ref({ expand: "Expand", close: "Close" }) } as unknown as ShellContext);
  app.mount(root);
  await nextTick();
  const pane = root.querySelector<HTMLElement>(".page-pane")!;
  const handle = root.querySelector<HTMLElement>(".pane-resize")!;
  /**
   * Presses the handle at x 500, moves to `to` and releases there (the browser ends the capture after the release), or
   * loses the capture without a release, as a cancelled drag does.
   */
  async function drag(to: number, end: "release" | "cancel" = "release") {
    handle.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 500, bubbles: true }));
    handle.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: to }));
    await nextTick();
    const during = { width: pane.style.getPropertyValue("--panel-width"), className: pane.className };
    if (end === "release") handle.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: to }));
    handle.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 1 }));
    await nextTick();
    return { during, after: pane.style.getPropertyValue("--panel-width") };
  }
  return { onExpand, onClose, drag };
}

// The agent-app states (DESIGN "Agent apps"): dragging the side past its bounds is a way to the other two states.
it("expands or closes a page dragged on past its bounds, and stops at a bound otherwise", async () => {
  const { onExpand, onClose, drag } = await sidePane();

  // 430 + (500 - 600) = 330: under the narrowest by less than the snap distance, so it only stops at the bound.
  const first = await drag(600);
  expect([onExpand.mock.calls.length, onClose.mock.calls.length]).toEqual([0, 0]);

  // A cancelled drag far past the narrowest only ends: nothing switches, and the width held at the bound.
  const pastNarrowest = await drag(700, "cancel");
  expect(pastNarrowest.during.width).toBe(first.after);
  expect(onClose).not.toHaveBeenCalled();

  // 360 + (500 - 700) = 160: far past the narrowest; releasing there closes the page and keeps the width it had.
  const closing = await drag(700);
  expect(closing.after).toBe(first.after);
  expect(onClose).toHaveBeenCalledTimes(1);

  // 360 + (500 - 50) = 810: past the widest by more than the snap distance; releasing there expands the page.
  const expanding = await drag(50);
  expect(expanding.after).toBe(first.after);
  expect(onExpand).toHaveBeenCalledTimes(1);
  // Dragging further past the widest holds the same width: the bound clamps it.
  const furtherOut = await drag(0, "cancel");
  expect(furtherOut.during.width).toBe(expanding.during.width);
  expect(parseFloat(expanding.during.width)).toBeGreaterThan(parseFloat(first.after));
});

it("provides the persistent page-pane element across keyed child remounts", async () => {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const routeKey = ref("/ontology/relations/detail");
  const seen: Array<HTMLElement | null> = [];
  const Child = defineComponent({
    setup() {
      const pane = inject(pagePaneElementKey, null);
      return () => {
        seen.push(pane?.value ?? null);
        return h("div", { "data-route": routeKey.value });
      };
    },
  });
  app = createApp({
    render: () =>
      h(
        ShellPagePane,
        {
          feature: { id: "panel", label: "Workspace", icon: "pages", availability: "page", withConversation: true },
          view: "side",
          busy: false,
          sending: false,
          disabled: false,
        },
        { default: () => h(Child, { key: routeKey.value }) },
      ),
  });
  app.provide(shellContextKey, {
    labels: ref({ expand: "Expand", close: "Close" }),
    questions: { pending: ref([]), sending: ref(false), view: { skipped: [] } },
  } as unknown as ShellContext);
  app.mount(root);
  await nextTick();
  const pane = root.querySelector<HTMLElement>(".page-pane")!;

  routeKey.value = "/ontology/relations";
  await nextTick();
  expect(seen.at(-1)).toBe(pane);
  expect(pane.isConnected).toBe(true);
});
