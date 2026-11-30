import type { Component } from "vue";
import type { PanelContext } from "./context";

/*
 * The authoring surface of `@ontomato/sdk/panel`. A panel module never uses these fallback implementations in the
 * platform: the host resolves `mountPanel` and `Projection` to the ones bound to that module's own direct run. They are
 * exported here so the SDK entry has the same shape for authoring-time typechecking and documentation.
 */

/** A panel module's mounted component: the component drawn inside the panel's HTML. */
export type PanelComponent = Component;

/** What a panel module's `mount` receives. */
export interface PanelMount {
  /** The panel's own context: its record, declaration, instance and draft. */
  context: PanelContext;
  /** The platform context belongs to a hosted application frame, not to a panel run in the platform document. */
  readonly appContext: never;
}

/** Replaced by the host with this run's own mount before a panel module is evaluated. */
export function mountPanel(_component: PanelComponent): Promise<PanelMount> {
  return Promise.reject(new Error("A panel module runs through its host"));
}

/** Replaced by the host with this run's own projection component before a panel module is evaluated. */
export { default as Projection } from "./ProjectionApi.vue";
