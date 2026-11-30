import type { Component } from "vue";
import type { AppsSdkComponentGroup } from "@ontomato/contracts/apps-sdk";
import type { ComponentStylePart } from "@ontomato/contracts/component-declaration";
import type { DirectPanelPortType } from "@ontomato/contracts/panel-manifest";
import type { PanelReadResultId } from "@ontomato/contracts/platform-object-types";

/*
 * What a component of this SDK version offers a projection (overall design 3.1, 3.2): its identity, whether it presents
 * or controls, its applicable object types (bind through a projection's declared reads or operations), the parameters
 * it takes and the state it hands its host. What a projection can do is not the component's: the projection names its
 * owners' operations, whatever draws it.
 *
 * Type tools read a component's props and events; they cannot read what the component *means* — that a table bound to a
 * scheduled task reads it, that a button bound to `schedules.runNow` runs it. So the meaning is declared here, once,
 * beside the component it describes, and the generated catalogue and its document are read from these declarations.
 */

/** What a component is for: something drawn, or something the reader operates. */
export type ComponentRole = "presentation" | "control";

/** Purpose group used to organize the component catalogue overview. */
export type ComponentGroup = AppsSdkComponentGroup;

export interface ComponentMetadata {
  /** The identity the catalogue and the graph use, e.g. `ScheduledTaskTable`. */
  readonly componentId: string;
  /** The public module an app imports it from, e.g. `@ontomato/sdk/form`. */
  readonly module: string;
  readonly exportName: string;
  readonly role: ComponentRole;
  /** Purpose group for the component catalogue overview (list, detail, form, action, chart, graph, content, conversation, layout). */
  readonly group: ComponentGroup;
  /**
   * What the component means in one sentence, as its readers and an agent need it: what it draws or does, and what it
   * does not. The catalogue's description is this text; a second copy is not kept.
   */
  readonly meaning: string;
  /** Its side effects, when it has any: a save, a run, a request. Absent for a component that only displays. */
  readonly effects?: string;
  /**
   * The facts it reads from the platform, by the name a projection's `data` gives each: what results that read may
   * produce, and whether every placement must supply it. A component that reads no platform data omits this, or declares
   * an empty table to say so.
   */
  readonly data?: Readonly<Record<string, {
    readonly results: readonly PanelReadResultId[] | "fromBinding";
    readonly required: boolean;
    /** The read parameters it gives itself at run time, beside what the projection maps. */
    readonly runtimeParams?: readonly string[];
  }>>;
  /**
   * Applicable object types (bind through a projection's declared reads or operations), as `Kind:id` or `Kind:*`
   * when any of that kind applies.
   */
  readonly bindsElement?: readonly string[];
  /**
   * Author-facing configuration prop names (camelCase, matching Vue `defineProps` and `panel.json` `config` keys).
   * The SDK build resolves each declared name against the component's Vue prop metadata and emits ONLY this list as
   * `config` in `components.json` and `docs/components/<ComponentId>.md`; host-only inputs, platform-fixed styles, and
   * single-page presentation knobs stay out of author-facing documentation unless explicitly declared here.
   */
  readonly configProps?: readonly string[];
  /** The parameters it takes, by name; a projection's `inputs` are these. */
  readonly inputs?: Readonly<Record<string, DirectPanelPortType>>;
  /**
   * The values it hands its panel that a placement can bind to the panel's state, by name and type. An object of the
   * projection's own type is `objectType: "@binding"`, which registration resolves to the type the projection binds.
   * A signal that carries no state (a click to open, a viewport) is one of its events, not an output.
   */
  readonly outputs?: Readonly<Record<string, DirectPanelPortType>>;
  /**
   * Read-only outputs published to the panel instance (`outputs[member][name]`), kept separate from writable
   * `manifest.state` so panels can read counts, labels, dirty flags or form drafts without exposing them to page agents.
   */
  readonly readOnlyOutputs?: Readonly<Record<string, DirectPanelPortType>>;
  /**
   * CSS style part selectors published in this SDK release for panel appearance overrides. Each release declares only
   * the parts it ships, written to `components.json` and `docs/components/<ComponentId>.md`.
   */
  readonly parts?: readonly ComponentStylePart[];
}

/**
 * Declares one component's metadata. The SDK build reads the full declaration (including the build-time `configProps`
 * allowlist) statically from source to generate `components.json` and component docs; at runtime `configProps` is
 * omitted so catalogue entries match the strict runtime schema directly.
 */
export function defineComponentMeta<const Meta extends ComponentMetadata>(meta: Meta): Omit<Meta, "configProps"> {
  if (!("configProps" in meta)) return meta;
  return Object.fromEntries(
    Object.entries(meta).filter(([key]) => key !== "configProps"),
  ) as Omit<Meta, "configProps">;
}

/** One port of a component as its source declares it: a prop, an event or a slot, with its type and its comment. */
export interface ComponentPort {
  readonly name: string;
  readonly type: string;
  readonly description: string;
}

/**
 * A component's ports — its props, its events and its slots — read by the build from the component's own source, the
 * same reading its reference is written from, so what a directory shows of a component never differs from its code.
 */
export interface ComponentPorts {
  readonly props: readonly (ComponentPort & { readonly required: boolean; readonly default?: string })[];
  readonly events: readonly ComponentPort[];
  readonly slots: readonly ComponentPort[];
}

/** The catalogue a build writes as `components.json`: every declared component of one SDK version, with its ports. */
export interface ComponentCatalogue {
  readonly version: string;
  readonly components: readonly (Omit<ComponentMetadata, "configProps"> & {
    readonly config?: ComponentPorts["props"];
    readonly ports: ComponentPorts;
  })[];
}

/** A component the catalogue describes, resolved back to the export a page imports. */
export interface DeclaredComponent {
  readonly metadata: ComponentMetadata;
  readonly component: Component;
}
