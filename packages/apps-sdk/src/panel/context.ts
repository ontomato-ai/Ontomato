import { computed, inject, onBeforeUnmount, type ComputedRef, type InjectionKey, type Ref } from "vue";
import type { AppBridgeExpandPageComposer } from "@ontomato/contracts/app-bridge";
import type { PanelCurrentUser } from "@ontomato/contracts/panel-host";
import { panelChildCollectionQuerySchema, type PanelManifest, type PanelOperationCall } from "@ontomato/contracts/panel-manifest";
import type { ApplicationEntryMenu, CurrentApplicationEntry, PanelDefinitionContent, ProductProjection } from "@ontomato/contracts/product-panels";
import type { PanelInstance } from "./instance";
import type { PanelObjectRef } from "./state";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { PanelFormField } from "@ontomato/contracts/panel-projection";
import { scopedFormSlot, type PanelFormAdapter, type PanelFormAdapters, type PanelFormHandle } from "./forms";
import {
  adapterPart,
  platformObjectAdapter,
  type PlatformGraphNode,
  type PlatformObjectAdapter,
  type PlatformObjectGraph,
  type PlatformObjectQuery,
  type PlatformObjectQueryResult,
} from "./platform-objects";
import { valueAt } from "./form-values";
import { resolveActiveField } from "../base/form-placement";
import { formFieldSlotKey, useListRowSlot } from "./slot-context";
import { projectionElement } from "./projection-element";
import type { PanelObservePort, PanelReadPort } from "./direct";
import type { PanelText } from "./text";
import type { AppMenuGroup, PanelBackHandlerRegistration } from "@ontomato/platform-shell";

export type { PanelBackHandlerRegistration, PanelCurrentUser };

/*
 * The panel context the SDK provides to a panel's own module (overall design 3.3, 3.4): the panel's declaration, the
 * instance it is being shown as, and the platform ports the SDK itself uses. A panel author writes the declaration and
 * places its projections; none of what happens here is written per panel — the SDK reads a projection, draws it,
 * registers its ports, reports the page context and runs the operations.
 */

/** The panel context, provided by the host that mounted the panel. */
export const panelContextKey: InjectionKey<PanelContext> = Symbol("panel-context");

/** The projection one component is drawn as: its record and the values its slot passes it. */
export const projectionKey: InjectionKey<ProjectionSlot> = Symbol("panel-projection");

/**
 * Form scope provided by official SDK overlays (`SdkDialog` / `SdkDrawer`). Forms mounted inside the overlay register
 * their slot here so closing the overlay asks before hiding or destroying unsaved edits and discards only the forms
 * owned by that overlay.
 */
export interface OverlayFormScope {
  register(slot: string, forms?: PanelFormAdapters): () => void;
}

export const overlayFormScopeKey: InjectionKey<OverlayFormScope> = Symbol("ontomato.overlayFormScope");

export interface ProjectionSlot {
  /** The slot of the panel's declaration this projection fills. */
  slot: string;
  projection: ProductProjection;
  inputs: Readonly<Record<string, unknown>>;
}

/**
 * What a panel's module gets while it is mounted. Everything here is one instance: the same panel open twice keeps two
 * states and two sets of registered projections.
 */
export interface PanelContext {
  readonly overlayRoot?: HTMLElement | null;
  readonly windowOverlayRoot?: HTMLElement | null;
  readonly overlayShown?: ComputedRef<boolean>;
  /**
   * What the panel is made of — its content, declaration and SDK version — as the host handed it over. The record's
   * identity and revision stay with the trusted host, which also runs a candidate preview this way.
   */
  readonly panel: PanelDefinitionContent;
  readonly manifest: PanelManifest;
  /** This instance: its state, page context, projections and operations. */
  readonly instance: PanelInstance;
  /** True while one or more refreshes triggered by `refreshObjects()` are in flight. */
  readonly refreshing?: ComputedRef<boolean>;
  /** Re-reads all mounted projections and data in this panel instance; resolves once they settle. */
  refreshObjects?: () => Promise<void>;
  /**
   * In an application's frame: the entry the reader opened (it follows the reader to another entry of the application),
   * and the menu the same resolution gave, to draw the frame's menu with and mark the entry. Null in any other panel.
   * Neither is the panel's state: they are the platform's, read only.
   */
  readonly currentEntry: ComputedRef<CurrentApplicationEntry | null>;
  readonly entryMenu: ComputedRef<ApplicationEntryMenu | null>;
  /** Optional host-supplied menu groups for hybrid built-in applications mixing panel entries and native pages. */
  readonly hostMenu?: ComputedRef<readonly AppMenuGroup[] | null>;
  /** Current signed-in user's public display info; null in editions without sign-in. Platform-owned, read-only. */
  readonly currentUser: ComputedRef<PanelCurrentUser | null>;
  /**
   * Reactive read-only check for whether the given object currently has any unsaved local draft in this browser.
   * Exposes only the boolean indicator; draft values and storage keys remain platform-internal.
   */
  hasLocalDraft(ref: PanelObjectRef): boolean;
  /** The projection record a slot's declaration names, read now from its owner. */
  projection(id: string): Promise<ProductProjection>;
  /** Runs one operation of this instance here, with the reader's own credential and the call it is given. */
  invoke(handlerRef: string, call: PanelOperationCall): Promise<unknown>;
  /** Hears that a projection's definition changed, by ID; the returned function stops it. */
  projectionsChanged(listener: (projectionId: string, revision?: number) => void): () => void;
  /**
   * Tells the host whether this instance holds unsaved changes, so a changed definition never replaces the reader's
   * form. A form component calls it for its own edits.
   */
  holdUnsaved(flag: Ref<boolean>): () => void;
  /**
   * The panel's own words (its content's `messages`) in the platform's current language: the current language, else
   * the deployment's default, else the key. The panel's HTML reads the same function as `t(key, params)`.
   */
  readonly t: PanelText;
  /**
   * Fetches and registers the resource clients a projection record binds — its type or operation, and a graph's edge
   * type — before the projection registers its ports, so a panel downloads only the clients of what it shows.
   */
  resources(projection: ProductProjection): Promise<void>;
  /**
   * Asks the host to expand the page's composer with the slot's declared agent target and optional prefill text.
   * The official entry control supplies the reader's click for declared submit and new-session actions.
   */
  expandPageComposer(request: AppBridgeExpandPageComposer, click?: MouseEvent): Promise<void>;
  /**
   * Opens one of the platform's addresses, such as `/agents/chat?agentId=…`. When it cannot — not the platform's own
   * address, a page the reader may not open — the platform says why on the page, and this rejects with that reason.
   */
  navigate(address: string): Promise<void>;
  /**
   * Leaves the current detail panel by stepping back one entry in browser history when an in-platform previous page
   * exists, otherwise navigating to `fallback` (typically the owning catalog path). Unsaved edits pass through the
   * platform's unified leave guard automatically.
   */
  navigateBack(fallback: string): Promise<void>;
  /**
   * Tells the reader briefly how something the page did went — "Exported", "Deleted", why a call failed — in the
   * platform's own message at the top of the window, as its pages do. It fades by itself and is available in panels
   * that run directly on the platform.
   */
  notify(message: { kind: "success" | "info" | "warning" | "error"; text: string }): void;
  /**
   * The platform's read entry for this panel's members' data, as the reader: a member, a datum and its values in, the
   * owner's answer out. In a frame it goes over the frame's request path; the host fills in which panel it is.
   */
  readPanelData: PanelReadPort;
  /** The host's continuous-read entry for append-delivered member data. */
  observePanelData?: PanelObservePort;
  /**
   * Registers a panel-local back/close step (LIFO) with the host so browser Back (when `pushHistory: true`) and Escape
   * (when no dialog/drawer/dropdown is open) run `onBack` after the host's unified unsaved-changes guard passes.
   */
  registerBackHandler?: (registration: PanelBackHandlerRegistration) => () => void;
  /**
   * Unified host confirmation for leaving unsaved edits (danger confirm button, Cancel focused by default). Resolves
   * `true` immediately when the panel has no unsaved changes or the reader confirms leaving; asks at most once per turn.
   */
  confirmLeaveUnsaved?: () => Promise<boolean>;
}

/**
 * The panel state one slot's input is filled from: the input a component names, or the slot's first. A component that
 * writes or reads "the object this slot is about" asks this, so it never guesses a state field name.
 */
export function slotState(manifest: PanelManifest, slot: string, input?: string): string {
  const state = slotInputState(manifest, slot, input);
  if (!state) throw new Error(`Slot '${slot}' fills no input, so it names no panel state`);
  return state;
}

/**
 * Like `slotState`, returning `null` when the member binds no state of that name: its input of the name, else its output
 * of the name (an output and an input of one name are bound once, by either), else, unnamed, its first input.
 */
export function slotInputState(manifest: PanelManifest, slot: string, input?: string): string | null {
  const declaration = manifest.members[slot];
  if (!declaration) throw new Error(`The panel declares no member '${slot}'`);
  const inputs = declaration.inputs ?? {};
  const [name] = input ? [input] : Object.keys(inputs);
  const source = name ? inputs[name] : undefined;
  if (source) return "state" in source ? source.state : null;
  return name ? declaration.outputs?.[name]?.state ?? null : null;
}

/** The panel state a named projection output port writes to, or `null` when the slot does not bind that output. */
export function slotOutputState(manifest: PanelManifest, slot: string, output: string): string | null {
  const declaration = manifest.members[slot];
  if (!declaration) throw new Error(`The panel declares no member '${slot}'`);
  return declaration.outputs?.[output]?.state ?? null;
}

/** Resolved panel context returned by `usePanelContext()`, guaranteeing `refreshing` and `refreshObjects`. */
export type ResolvedPanelContext = PanelContext & {
  readonly refreshing: ComputedRef<boolean>;
  refreshObjects(): Promise<void>;
};

/** The panel context a panel module runs under. */
export function usePanelContext(): ResolvedPanelContext {
  const context = inject(panelContextKey, null);
  if (!context) throw new Error("A panel's module runs under the SDK's panel host, which provides its context");
  if (context.refreshing && context.refreshObjects) {
    return context as ResolvedPanelContext;
  }
  const refreshing = context.refreshing ?? context.instance?.refreshing ?? computed(() => false);
  const refreshObjects = context.refreshObjects ?? (() => context.instance?.refreshObjects?.() ?? Promise.resolve());
  return Object.create(context, {
    refreshing: { value: refreshing, enumerable: true },
    refreshObjects: { value: refreshObjects, enumerable: true },
  }) as ResolvedPanelContext;
}

/**
 * What a component drawn as a projection reads: the record it is and the values its slot passed. A form component also
 * registers the adapter that holds its draft, so a draft of this projection reaches the component itself.
 */
export function useProjectionSlot(): ProjectionSlot {
  const slot = inject(projectionKey, null);
  if (!slot) throw new Error("A projection-aware component is drawn by <Projection>, which provides its slot");
  return slot;
}

/**
 * Computes the form registry key for the current projection slot: the manifest slot name for top-level forms, or a
 * row/card-scoped key when mounted inside an `ObjectList` row/card slot so multiple instances can coexist.
 */
export function projectionFormSlotKey(): string {
  const drawn = useProjectionSlot();
  const listRowSlot = useListRowSlot();
  if (!listRowSlot) return drawn.slot;
  const itemKey = listRowSlot.itemKey.value;
  const suffix = itemKey !== undefined
    ? (typeof itemKey === "string" ? itemKey : `${itemKey.className}:${itemKey.primaryKey}`)
    : `${listRowSlot.ref.value.className}:${listRowSlot.ref.value.primaryKey}`;
  return scopedFormSlot(drawn.slot, suffix);
}

/**
 * Registers a form component with the instance under its slot: the form other slots' field ports edit, the draft the
 * address names, the header's save and discard and the unsaved state the host is told.
 */
export function useProjectionForm(adapter: PanelFormAdapter): string {
  const context = usePanelContext();
  const drawn = useProjectionSlot();
  // A form may save itself or supply its draft to another member's operation.
  const hasOwnOperation = Object.keys(drawn.projection.operations ?? {}).length > 0;
  const hasSiblingDraftOperation = Object.values(context.manifest.members).some((member) =>
    Object.values(member.operationDrafts ?? {}).some((draft) => draft.slot === drawn.slot) ||
    Object.values(member.readOperationInputs ?? {}).some((input) => input.draft?.slot === drawn.slot));
  if (!hasOwnOperation && !hasSiblingDraftOperation)
    throw new Error(`The projection in member '${drawn.slot}' names no operation, so its form cannot save`);
  const registrationKey = projectionFormSlotKey();
  const unregisterForm = context.instance.forms.register(registrationKey, adapter);
  const overlayScope = inject(overlayFormScopeKey, null);
  const unregisterOverlay = overlayScope?.register(registrationKey, context.instance.forms);
  onBeforeUnmount(() => {
    unregisterOverlay?.();
    unregisterForm();
  });
  return registrationKey;
}

/** One field of a form in this panel instance, as a field projection reads and edits it. */
export interface ProjectionFormField {
  /** The owner's description of the field; undefined until the form has read it. */
  readonly field: ComputedRef<PanelFormField | undefined>;
  readonly value: ComputedRef<RuntimeJsonValue | undefined>;
  readonly error: ComputedRef<string | undefined>;
  readonly changed: ComputedRef<boolean>;
  /** Whether the reader may change it now: the owner's read-only rule and the form's own busy state. */
  readonly disabled: ComputedRef<boolean>;
  set(value: RuntimeJsonValue): void;
  setFromControl(value: RuntimeJsonValue): void;
  blurFromControl(): void;
}

/**
 * The form field this component edits inside an `ObjectForm`'s `#field-<path>`, `#field-<arrayPath>/*<itemPath>`, or
 * `#field` Vue slot: the value and dirty state belong to the enclosing `ObjectForm`, so any choice made here is saved,
 * discarded and drafted with it.
 */
export function useFormField(): ProjectionFormField {
  const { instance } = usePanelContext();
  const slot = inject(formFieldSlotKey, null);
  if (!slot) throw new Error("useFormField() must be called inside an ObjectForm field slot (#field-<path> or #field)");
  return formFieldAt(instance, slot.formSlot, () => slot.path.value);
}

/**
 * One field of the form in `formSlot` at an absolute pointer, which may follow a row as it moves (`path` is read each
 * time): its owner description, value, message and mark, and the edit that is the form's own.
 */
export function formFieldAt(instance: PanelInstance, formSlot: string, path: () => string): ProjectionFormField {
  const handle = computed<PanelFormHandle | undefined>(() => instance.forms.handle(formSlot));
  const resolved = computed(() => {
    const form = handle.value;
    if (!form || !form.fields.value.length) return undefined;
    const found = resolveActiveField(form.fields.value, form.values.value, path());
    if (!found) throw new Error(`The form in slot '${formSlot}' has no field ${path()}`);
    return found;
  });
  return {
    field: computed(() => resolved.value?.field),
    value: computed(() => (handle.value ? valueAt(handle.value.values.value, path()) : undefined)),
    error: computed(() => handle.value?.errors.value[path()]),
    changed: computed(() => handle.value?.changed.value.has(path()) === true),
    disabled: computed(() => !resolved.value || resolved.value.readOnly || handle.value!.busy.value),
    setFromControl(value) {
      const form = handle.value;
      if (form?.setFromControl) form.setFromControl(path(), value);
      else form?.set(path(), value);
    },
    blurFromControl() {
      handle.value?.blurFromControl?.(path());
    },
    set(value) {
      if (!handle.value) throw new Error(`Slot '${formSlot}' holds no form yet`);
      handle.value.set(path(), value);
    },
  };
}

/** Refresh this projection when a local or server operation changed an object it shows. */
export function useProjectionObjectRefresh(shows: (id: string) => boolean, refresh: () => unknown): void {
  const { instance } = usePanelContext();
  const slot = useProjectionSlot();
  onBeforeUnmount(instance.onObjectChanged(object => {
    if (!object || (projectionElement(slot.projection).id === object.objectType && shows(object.primaryKey))) return refresh();
  }));
}

export interface ProjectionObjects extends Required<Pick<PlatformObjectAdapter, "list" | "read">> {
  query(query?: PlatformObjectQuery): Promise<PlatformObjectQueryResult>;
}

function hasQueryParams(query: PlatformObjectQuery): boolean {
  return Boolean(
    query.parent
    || query.collection
    || query.objectType
    || query.search?.trim()
    || query.page
    || (query.filters && Object.values(query.filters).some((value) => value !== "")),
  );
}

/**
 * The objects of a type as its owner lists, queries and reads them — the type this projection binds, unless another is
 * named (a graph's edges). Every object read through it names itself to the instance, so the page context names the
 * selected object by its owner's label without any component doing so on its own.
 */
export function useProjectionObjects(objectType?: string): ProjectionObjects {
  const { instance } = usePanelContext();
  const type = objectType ?? projectionElement(useProjectionSlot().projection).id;
  return {
    async list() {
      const listed = await adapterPart(type, "list")();
      instance.nameObjects(type, listed);
      return listed;
    },
    async query(query = {}) {
      const childQuery = query.parent || query.collection
        ? panelChildCollectionQuerySchema.parse({ parent: query.parent, collection: query.collection })
        : null;
      const adapter = platformObjectAdapter(type);
      if (adapter.query) {
        const result = await adapter.query(childQuery ? { ...query, ...childQuery } : query);
        if (childQuery) {
          instance.nameChildObjects(childQuery.parent, childQuery.collection, result.items);
          return result;
        }
        const byType = new Map<string, { primaryKey: string; label: string }[]>();
        for (const item of result.items) {
          const itemType = item.className ?? query.objectType ?? type;
          let bucket = byType.get(itemType);
          if (!bucket) {
            bucket = [];
            byType.set(itemType, bucket);
          }
          bucket.push(item);
        }
        for (const [itemType, items] of byType) instance.nameObjects(itemType, items);
        return result;
      }
      if (hasQueryParams(query)) throw new Error(`Platform object '${type}' has no query`);
      const listed = await adapterPart(type, "list")();
      instance.nameObjects(type, listed);
      return { items: listed, total: listed.length };
    },
    async read(primaryKey) {
      const found = await adapterPart(type, "read")(primaryKey);
      instance.nameObjects(type, [found]);
      return found;
    },
  };
}

/**
 * The graph source port for the projection's bound type. Every node returned by `start` or `neighbors` registers its
 * owner label on the panel instance, so `pageContext.selection` names selected graph nodes without extra reads.
 */
export function useProjectionGraph(objectType?: string): PlatformObjectGraph {
  const { instance } = usePanelContext();
  const type = objectType ?? projectionElement(useProjectionSlot().projection).id;
  const nameNodes = (nodes: readonly PlatformGraphNode[]) => {
    const byType = new Map<string, { primaryKey: string; label: string }[]>();
    for (const node of nodes) {
      let bucket = byType.get(node.className);
      if (!bucket) {
        bucket = [];
        byType.set(node.className, bucket);
      }
      bucket.push({ primaryKey: node.primaryKey, label: node.label });
    }
    for (const [className, items] of byType) instance.nameObjects(className, items);
  };
  return {
    counts() {
      const fn = adapterPart(type, "graph").counts;
      if (!fn) throw new Error(`Platform object '${type}' has no graph counts`);
      return fn();
    },
    async start() {
      const fn = adapterPart(type, "graph").start;
      if (!fn) return null;
      const node = await fn();
      if (node) nameNodes([node]);
      return node;
    },
    async neighbors(query) {
      const result = await adapterPart(type, "graph").neighbors(query);
      nameNodes([result.node, ...result.neighbors]);
      return result;
    },
  };
}
