import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import {
  PANEL_LOAD_ERROR_CODES,
  type BlockedUnsavedForm,
  type DisplayLoad,
  type FormFillOutcome,
  type FormFillRequestInput,
  type PageActionOutcome,
  type PageActionRequestInput,
} from "@ontomato/contracts/agent-presentation";
import type { PanelDefinitionSnapshot, ProductDefinitionRevision, ProductDefinitionTarget } from "@ontomato/contracts/product-subscriptions";
import { inject, nextTick, onScopeDispose, shallowRef, watch, type ComputedRef, type InjectionKey, type Ref, type ShallowRef } from "vue";
import { onDocumentVisibility } from "@ontomato/foundation-ui/visibility";
import type { PageContext } from "@ontomato/contracts/page-context";
import type { ApplicationEntryMenu, CurrentApplicationEntry } from "@ontomato/contracts/product-panels";
import {
  panelAddress,
  panelAddressState,
  presentationAppliesAddress,
  restoredPanelAddressState,
  type PanelCurrentUser,
  type PanelDefinitionMode,
  type PanelHostSource,
  type PanelRefreshPort,
} from "@ontomato/contracts/panel-host";
import {
  candidateProjectionIds,
  normalizeExternalPanelStatePatch,
  normalizePanelDeepLinkState,
  panelStateValueSchema,
  type PanelObjectIdentity,
  type PanelOperation,
  type PanelThemeOverrides,
} from "@ontomato/contracts/panel-manifest";
import type { PanelCompletedOperation, PanelOperationAffected } from "@ontomato/contracts/panel-operations";
import { adoptPanelStyle, PanelStyleOutsideError, scopedPanelStyle, splitCodedPanelHtml } from "./panel-content";
import { scanPanelContentAssetReferences, type ApplicationAssetManifest } from "@ontomato/contracts/application-assets";
import type { PanelUseRef } from "@ontomato/contracts/panel-agent";
import type { PanelDefinitionContent, ProductPanel } from "@ontomato/contracts/product-panels";
import type { PanelBackHandlerRegistration } from "./panel-back";

/** An instance's deep-linkable state as the host carries it. */
export type PanelHostState = Record<string, RuntimeJsonValue>;
import { randomId } from "@ontomato/contracts/random-id";

/*
 * A panel instance in the platform (overall design 3.4, "generic PanelHost"): the same component shows the panel full
 * screen, beside a conversation and inside another application, because all three only need a use relation, the current
 * record and somewhere to show it.
 *
 * Every panel is a Vue component — its `panel.html` template and its module — run in the platform's own document (user's
 * ruling, 2026-11-20: Vue is the only way a panel is written). Its instance has one lifecycle here: the address state,
 * page context, operations, refresh and definition changes it reports. No panel runs in a sandbox frame: coded and
 * template-only panels use this same direct host path.
 *
 * What the host does, and a panel's author therefore does not: read the use relation and the record, keep the declared
 * deep-linkable state in the address, hand the reader's page context to whoever writes the message, pass a changed
 * projection or panel definition to the running instance, and never replace a form the reader has unsaved.
 */

/**
 * What the platform gives a panel host. The source is either a registered use relation with its current record — Java's
 * `GET /platform/applications/:applicationId/panel-uses` and Node's `GET /api/product-panels/:id`, both checking the
 * reader's use themselves — or an author's workspace candidate, which Node reads under the author's workspace access and
 * which has no panel ID, revision or use of its own.
 */
/** A registered panel record paired with its owning application's current static asset manifest (if any). */
export interface PanelHostPanelRead {
  panel: ProductPanel;
  applicationAssets?: ApplicationAssetManifest;
}

export interface PanelHostPort<Source extends HostedPanelSource = HostedPanelSource> {
  /** What this instance shows. A candidate is read again when the reader comes back to the page. */
  source(): Promise<Source>;
  /** The page key for this instance: the use relation's, or the one the candidate is previewed as. */
  readonly pageKey: string;
  /** The application use this instance shows; a candidate preview has none. */
  readonly use: PanelUseRef | null;
  /** A registered panel's current record and application asset manifest, read again when its revision moves. */
  panel(panelId: string): Promise<PanelHostPanelRead>;
  /** Current static asset manifest for the active registered application entry, checked on reopen/resume. */
  applicationAssets?(): Promise<ApplicationAssetManifest | undefined>;
  /**
   * Resolves static `app-asset:assets/<path>` literals in the panel's HTML/CSS into in-memory `blob:` URLs
   * before template compilation and stylesheet adoption, returning a `dispose()` callback called on unmount.
   */
  prepareAssets?(source: Source): Promise<{ html: string; style?: string; dispose(): void }>;
  /**
   * Starts a panel in the platform's own document: its module, run once for this instance, mounts its component into
   * `target.element` from `target.template`. Its instance reads what its members show through the platform as the reader;
   * the host keeps the instance's lifecycle. It settles once the module has mounted it, and fails with whatever stopped
   * the module.
   */
  coded(source: Source, run: DirectPanelRun, target: CodedPanelTarget): Promise<DirectPanelMount>;
  snapshot(panelId: string): Promise<PanelDefinitionSnapshot>;
  /**
   * Whether the latest `source()` call already verified access and reconciled revisions against a server snapshot
   * before returning, so initial `load()` does not issue a duplicate snapshot immediately after mounting.
   */
  sourceReconciled?(): boolean;
  /**
   * Whether the use relation this host opens is still the application's, bound to the same panel: what a kept page is
   * checked against when it is shown again. A candidate has no relation to check.
   */
  current?(): Promise<boolean>;
  mode: PanelDefinitionMode;
}

/** What a host shows: a registered use relation with its record, or an author's candidate. */
export type HostedPanelSource = PanelHostSource;

/** The projections a source places directly: its members whose target is a fixed projection. */
function projectionIdsOf(shown: HostedPanelSource, includeCandidates = false): string[] {
  return Object.values(shown.panel.manifest.members).flatMap(({ target }) =>
    "projectionId" in target ? [target.projectionId] : includeCandidates ? candidateProjectionIds(target) : []);
}

/** What the host hands a panel's instance: where it is, what its address asks for, and where it reports. */
export interface DirectPanelRun {
  overlayRoot?: HTMLElement;
  windowOverlayRoot?: HTMLElement;
  overlayContainer?: () => HTMLElement | null | undefined;
  shown?: () => boolean;
  /** Output names wired by the parent of a placed panel. */
  readonly boundOutputs?: ReadonlySet<string>;
  /** The page's registration key. */
  pageKey: string;
  /** The instance's address, with its state, as the reader and a message see it. */
  url: () => string;
  label: () => string;
  /** The initial state supplied by the address, the entry and live state. */
  initial: PanelHostState;
  /**
   * Its deep-linkable state, as it holds it at the address it was told last: the host carries it into the address, and
   * ignores a report for an address it has since replaced. The first report says the instance runs.
   */
  state(state: PanelHostState, fromAddress: string): void;
  context(context: PageContext): void;
  operations(operations: readonly PanelOperation[]): void;
  dirty(dirty: boolean): void;
  /** The panel cannot run, and why. */
  failed(reason: unknown): void;
  /**
   * The placement's theme, for a panel another panel places: the host lays it over the placed panel's own theme on the
   * placed panel's element, so this placement's values win over the panel's.
   */
  theme?: PanelThemeOverrides;
  /**
   * Only for an application's frame panel: the entry the platform resolved for this address, the menu the same answer
   * gave, and where the entry's content goes. Absent, the panel is not running as a frame.
   */
  currentEntry?: {
    /** The entry shown now; it changes when the reader opens another entry of the application, the frame staying. */
    readonly entry: Readonly<Ref<CurrentApplicationEntry>>;
    /** The resolution's menu (its groups and the reader's visible entries), the same answer that admitted the entry. */
    readonly menu: Readonly<Ref<ApplicationEntryMenu>>;
    /**
     * Optional host-supplied menu groups for hybrid built-in applications that still mix panel entries and native pages
     * inside one menu; absent for pure panel applications, which read `menu` directly.
     */
    readonly hostMenu?: Readonly<Ref<readonly import("./types").AppMenuGroup[] | null>>;
    /** Puts the content instance the host admitted and runs into `element`; never a new one. */
    place(element: HTMLElement): { dispose(): void };
  };
  /**
   * Current application frame state for content panels rendered inside a framed application (or beside a conversation
   * with a `frame` segment in the address).
   */
  frameState?: () => Readonly<Record<string, RuntimeJsonValue>> | undefined;
  /** Registers a panel-local back/close step (LIFO) with the host's history and Escape coordinator. */
  registerBackHandler?: (registration: PanelBackHandlerRegistration) => () => void;
  /** Leaves the current detail page via browser history when an in-platform previous page exists, else falls back to `fallback`. */
  navigateBack?: (fallback: string, navigate: (address: string) => Promise<void>) => Promise<void>;
  /** Unified host confirmation for leaving unsaved edits (danger confirm button, Cancel focused by default). */
  confirmLeaveUnsaved?: () => Promise<boolean>;
  /** Current signed-in user's public display info; null in editions without sign-in. */
  currentUser?: () => PanelCurrentUser | null;
}

/** Platform-provided reactive current user display info injected by `PanelHost` when running inside the platform shell. */
export const platformCurrentUserKey: InjectionKey<ComputedRef<PanelCurrentUser | null>> =
  Symbol("platform-current-user");

/** A started panel instance, as its host drives it. */
export interface DirectPanelMount {
  /** The address changed outside the instance (the reader went back, a link was followed): its state follows. */
  address(url: string): void;
  /** Reads the instance's live public state, including fields that are absent from the address. */
  publicState(): Readonly<Record<string, RuntimeJsonValue>>;
  /** Synchronously returns dirty forms (mounted or stashed, local or nested) affected by a proposed state patch. */
  findBlockedForms?(patch: Readonly<Record<string, RuntimeJsonValue>>): readonly BlockedUnsavedForm[];
  /** Checks whether an agent state patch would affect any dirty form (waiting for in-flight auto-saves first). */
  checkAgentStateChange?(
    patch: Readonly<Record<string, RuntimeJsonValue>>,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly blockedForms: readonly BlockedUnsavedForm[] }>;
  /** Guards and commits a panel state change before mutating state. */
  requestStateChange?(
    patch: Readonly<Record<string, RuntimeJsonValue>>,
    options?: { readonly source?: "human" | "agent" | "auto" },
  ): Promise<
    | { readonly ok: true; readonly changed: boolean }
    | { readonly ok: false; readonly reason: "cancelled" | "blocked_unsaved" | "skipped_auto"; readonly blockedForms: readonly BlockedUnsavedForm[] }
  >;
  /** Updates any declared public state fields in place (including non-deepLink fields), without reload or writes. */
  setState?(patch: Readonly<Record<string, RuntimeJsonValue>>): void;
  /** Objects it may show changed: it reads again what it shows of them. */
  refresh(target: PanelObjectIdentity | null, affected?: PanelOperationAffected, operation?: PanelCompletedOperation): void;
  /** Projections it places have newer definitions or changed access: it reads them again. */
  projectionsChanged(projections: readonly { id: string; revision?: number }[]): void;
  /** Whether its reads may run: not while its page is out of the reader's view. */
  activate(active: boolean): void;
  invoke(id: string, input?: Readonly<Record<string, unknown>>): Promise<unknown>;
  fillForm?(request: FormFillRequestInput): Promise<FormFillOutcome>;
  executeAction?(request: PageActionRequestInput): Promise<PageActionOutcome>;
  snapshotMeta?(): {
    readonly panelInstanceId?: string;
    readonly memberInstances?: Readonly<Record<string, string>>;
    readonly entryInstances?: Readonly<Record<string, string>>;
    readonly checkedKeys?: Readonly<Record<string, readonly string[]>>;
  };
  isLoading?(): boolean;
  dispose(): void;
}

export type { ProductDefinitionChangedEvent as DefinitionChanged } from "@ontomato/contracts/product-panels";

export const panelHostKey: InjectionKey<PanelHostPort> = Symbol("panel-host");

/** The page region a panel's ordinary overlays belong to; whole-window overlays still use the window root. */
export const panelOverlayContainerKey: InjectionKey<Readonly<Ref<HTMLElement | null>>> = Symbol("panel-overlay-container");

/** The platform's panel host, or nothing where panels cannot be opened. */
export function usePanelHostPort(): PanelHostPort | null {
  return inject(panelHostKey, null);
}

/** One running panel instance: its source, the frame it runs in and what it reports. */
export interface PanelInstanceView {
  /** What the instance shows, once read: the registered use and record, or the workspace candidate. */
  readonly source: Ref<HostedPanelSource | null>;
  /** What a message from this instance carries now; null until the panel's module reports. */
  readonly pageContext: Readonly<ShallowRef<PageContext | null>>;
  /** The running panel: the element its component is mounted in, and its instance; null until it runs. */
  readonly direct: Readonly<ShallowRef<DirectInstance | null>>;
  /** What names this instance's element, where its panel's CSS applies. */
  readonly instance: string;
  /** Live mount identity that rotates whenever the panel definition is replaced in place. */
  readonly mountId: Readonly<Ref<string>>;
  /** What the panel's author should know without the panel failing: its CSS reached outside it and applies nowhere. */
  readonly notice: Readonly<ShallowRef<string>>;
  /** The reader's deep-linkable state, as the address carries it. */
  readonly state: Ref<PanelHostState>;
  /** The instance's address, with its state; never a credential or a form value. */
  readonly address: Ref<string>;
  /** The operations the instance offers, as its frame reported them. */
  readonly operations: Readonly<Ref<readonly PanelOperation[]>>;
  readonly error: Ref<string>;
  readonly personalStateFailure: Readonly<ShallowRef<{ message: string; retry: () => void } | null>>;
  readonly displayLoad: Readonly<ShallowRef<DisplayLoad>>;
  readonly dirty: Readonly<ShallowRef<boolean>>;
  /** Resolves once the source is read. */
  readonly ready: Promise<void>;
  /**
   * Objects the instance may show changed (U10): what it shows of the target is read again — everything it shows when
   * there is none — and a direct instance also matches the owner's affected objects and types against what it read.
   */
  refresh(target: PanelObjectIdentity | null, affected?: PanelOperationAffected, operation?: PanelCompletedOperation): void;
  /** A person clicked one of those operations: the instance runs it, and the promise settles with its answer. */
  invoke(id: string, input?: Readonly<Record<string, unknown>>): Promise<unknown>;
  /**
   * Validates a public state patch against the currently loaded panel manifest without mutating state and returns its
   * canonical runtime values. `address` is the target address whose restored state scopes parent-scoped shorthand.
   */
  validateState(
    patch: Readonly<Record<string, RuntimeJsonValue>>,
    address?: string,
  ): Readonly<Record<string, RuntimeJsonValue>>;
  /** Applies a valid live patch to declared public state in place; an invalid patch is dropped as a whole. */
  applyState(patch: Readonly<Record<string, RuntimeJsonValue>>): void;
  /** Returns the dirty forms whose bound inputs would be changed by the proposed address and/or state patch. */
  blockedForms(next: { address: string; state?: Readonly<Record<string, RuntimeJsonValue>> }): readonly BlockedUnsavedForm[];
  /** Whether the proposed address and patch change a dirty form's bound inputs. */
  blocksNavigation(next: { address: string; state?: Readonly<Record<string, RuntimeJsonValue>> }): boolean;
  /** Guards a human same-page address/state navigation before the URL moves, settling affected dirty forms on confirm. */
  guardNavigation(next: Parameters<PanelInstanceView["blocksNavigation"]>[0]): Promise<boolean>;
  /** Checks whether an agent same-page presentation would affect any dirty form (after in-flight auto-saves settle). */
  guardAgentPresentation(
    next: Parameters<PanelInstanceView["blocksNavigation"]>[0],
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly blockedForms: readonly BlockedUnsavedForm[] }>;
  /** Applies deep-link overrides before the address reaches a panel with unsaved edits. */
  presentationAddress(address: string, patch: Readonly<Record<string, RuntimeJsonValue>>): string;
  /** Fills explicit fields on a mounted live form through the form's own editing entry. */
  fillForm(request: FormFillRequestInput): Promise<FormFillOutcome>;
  /** Executes a declared operation or local semantic action through the mounted component's own UI entry. */
  executeAction(request: PageActionRequestInput): Promise<PageActionOutcome>;
  /** Live binding metadata (mount/panel/member/entry instance IDs and checked row keys) for display snapshots. */
  snapshotMeta(): {
    readonly mountId: string;
    readonly panelInstanceId?: string;
    readonly memberInstances?: Readonly<Record<string, string>>;
    readonly entryInstances?: Readonly<Record<string, string>>;
    readonly checkedKeys?: Readonly<Record<string, readonly string[]>>;
  };
  /** True while the panel definition, direct mount, or declared members are still loading. */
  isLoading(): boolean;
}

/**
 * What a panel host says to a reader, in the platform's language: the platform that mounts the host supplies the words,
 * as it does the shell's.
 */
export interface PanelHostLabels {
  /** An operation was asked of the panel before its frame started. */
  notStarted: string;
  /**
   * What the frame reports when the panel's own text fails before it can say so itself: a file it could not load (where
   * `{file}` stands for that file), and a script that failed while it ran or rejected with nothing to say.
   */
  failures: { fileUnavailable: string; scriptThrew: string; scriptRejected: string };
  /** What a panel tells its author: its CSS reached outside it. */
  content: { styleOutside: string };
  /** The page command that reads the panel's shown data again. */
  refresh: string;
}

/** A running panel: the element its own component is mounted in, which the host places in the page, and its instance. */
export interface DirectInstance {
  element: HTMLElement;
  mount: DirectPanelMount;
}

/** Where a panel mounts: the element the host made for it, and the template its `#app` holds. */
export interface CodedPanelTarget {
  element: HTMLElement;
  template: string;
}

/** Each instance's own name for its element, so its panel's CSS reaches it and no other. */
let instances = 0;
export function newPanelInstanceName(): string {
  return `panel-${++instances}`;
}

export function createPanelOverlayRoot(
  instance: string,
  shown: () => boolean,
  container?: () => HTMLElement | null | undefined,
) {
  const make = () => {
    const root = document.createElement("div");
    root.className = "panel-host-overlay-root";
    root.dataset.panelInstance = instance;
    root.dataset.panelOverlayRoot = "";
    return root;
  };
  const windowElement = make();
  document.body.append(windowElement);
  const element = container ? make() : windowElement;
  const stopContainer = container
    ? watch(() => container() ?? null, (target) => {
        const next = target ?? document.body;
        if (element.parentElement !== next) next.append(element);
      }, { immediate: true, flush: "sync" })
    : undefined;
  const stop = watch(shown, (visible) => {
    for (const root of new Set([element, windowElement])) {
      root.hidden = !visible;
      root.style.display = visible ? "" : "none";
      root.inert = !visible;
    }
  }, { immediate: true, flush: "sync" });
  return {
    element,
    windowElement,
    dispose() {
      stop();
      stopContainer?.();
      element.remove();
      if (windowElement !== element) windowElement.remove();
    },
  };
}

/**
 * Where a panel's component mounts in this document: an element carrying its `#app`'s own attributes, the template
 * `#app` holds, and the panel's CSS, which its host scopes to the instance.
 */
export function codedPanelTarget(html: string): CodedPanelTarget & { css: string } {
  const { template, rootAttributes, css } = splitCodedPanelHtml(html);
  const element = globalThis.document.createElement("div");
  for (const [name, value] of Object.entries(rootAttributes)) element.setAttribute(name, value);
  // A bare `#app` mount wrapper (neither class nor inline style) is transparent to layout so the panel's own root
  // sits directly inside the definite-height content box.
  if (!("class" in rootAttributes) && !("style" in rootAttributes)) element.dataset.panelBareRoot = "";
  return { element, template, css };
}

export interface PanelInstanceOptions {
  /** The words the host shows the reader. */
  labels: PanelHostLabels;
  /** What a message calls the page: the registered panel's own name, and whatever the page adds to it, or the page's word for a candidate. */
  label: (source: HostedPanelSource) => string;
  /**
   * The page's address as the reader and a message see it — the use relation's full path, or the candidate preview's
   * address — without any state. The instance's declared deep-linkable state is added to it here, and that is the only thing the address
   * carries beyond the page itself: no credential and no form value ever goes into it.
   */
  address: () => string;
  /** The current external address's requested state, including updates on the same page. */
  initial: () => Record<string, unknown>;
  /** State values supplied by the application entry. */
  entryInputs?: () => Readonly<Record<string, RuntimeJsonValue>> | undefined;
  /** Ordered initial live state patches (covering all declared public state, not only deepLink) for a newly opened panel. */
  liveState?: () => readonly Readonly<Record<string, RuntimeJsonValue>>[] | null;
  /** Entry-wired state field names that cannot be overridden by live state patches. */
  wired?: () => readonly string[];
  /**
   * Whether the reader is on this instance's page. A page kept while the reader is on another of its application's pages
   * holds no stream and its frame may ask for nothing; shown again, it is checked before its frame may. Absent means
   * always shown.
   */
  shown?: () => boolean;
  /** A kept page shown again passed its checks: its frame may ask again, and its objects are being read again. */
  reopened?: () => void;
  /** A kept page shown again is no longer the application's: its use relation was withdrawn or bound elsewhere. */
  withdrawn?: () => void;
  /** For an application's frame panel: the entry shown in it, the menu and where the entry's page goes. */
  currentEntry?: DirectPanelRun["currentEntry"];
  /** Current application frame state for content panels inside a framed application entry. */
  frameState?: DirectPanelRun["frameState"];
  /** Registers a panel-local back/close step (LIFO) with the host's history and Escape coordinator. */
  registerBackHandler?: DirectPanelRun["registerBackHandler"];
  /** Leaves the current detail page via browser history when an in-platform previous page exists, else falls back to `fallback`. */
  navigateBack?: DirectPanelRun["navigateBack"];
  /** Unified host confirmation for leaving unsaved edits. */
  confirmLeaveUnsaved?: DirectPanelRun["confirmLeaveUnsaved"];
  /** Current signed-in user's public display info. */
  currentUser?: DirectPanelRun["currentUser"];
  /** The page region this instance's ordinary overlays belong to. */
  overlayContainer?: () => HTMLElement | null | undefined;
}

/** What a failure is called in the panel's error place: its own message, or what it was, verbatim. */
const failureText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

export class PanelPersonalStateReadError extends Error {
  constructor(cause: unknown) {
    super(failureText(cause), { cause });
  }
}

function httpStatusOf(failure: unknown) {
  if (failure instanceof Error && "status" in failure && typeof failure.status === "number") return failure.status;
}

/** What a display receipt says when the panel's page could not read what it shows: the failure, with its HTTP status. */
export function panelUnavailable(failure: unknown): DisplayLoad {
  const message = failureText(failure);
  const status = httpStatusOf(failure);
  return {
    status: "error",
    error: { code: PANEL_LOAD_ERROR_CODES.panelUnavailable, message: status === undefined ? message : `HTTP ${status}: ${message}` },
  };
}

// The bootstrap script can distinguish browser load failures before the SDK starts and sends its own reports.
const loading: DisplayLoad = { status: "loading" };

/**
 * Loads one panel instance from its source and keeps it current. The instance is this composable's alone: two
 * callers of the same panel hold two states, and neither sees the other's selection.
 */
export function usePanelInstance(port: PanelHostPort, options: PanelInstanceOptions): PanelInstanceView {
  const source = shallowRef<HostedPanelSource | null>(null);
  const direct = shallowRef<DirectInstance | null>(null);
  const instance = newPanelInstanceName();
  const mountId = shallowRef(randomId());
  const notice = shallowRef("");
  /** Takes the drawn panel's CSS away again. */
  let dropStyle: (() => void) | undefined;
  let dropAssets: (() => void) | undefined;
  let dropOverlay: (() => void) | undefined;
  const pageContext = shallowRef<PageContext | null>(null);
  const error = shallowRef("");
  const personalStateFailure = shallowRef<{ message: string; retry: () => void } | null>(null);
  const displayLoad = shallowRef(loading);
  const dirty = shallowRef(false);
  const state = shallowRef<PanelHostState>({});
  const address = shallowRef("");
  const operations = shallowRef<readonly PanelOperation[]>([]);
  /** Whether the direct instance reported its first state. */
  let instanceReady = false;
  let instanceAddress = "";
  let adoptedExternalAddress = "";
  let pendingDirectAddress: string | null = null;
  let pendingLiveState: Readonly<Record<string, RuntimeJsonValue>>[] = [];
  let appliedExternalEntry: PanelHostState = {};
  /** Whether the instance's reads may run: not while its page is out of view. */
  let bridgeOpen = true;
  let active = true;
  let author: ReturnType<Extract<PanelDefinitionMode, { kind: "author" }>["definitions"]["observe"]> | undefined;
  const pending = new Map<string, ProductDefinitionRevision>();
  /** Fixed projections reported `forbidden` by the latest snapshot: forced re-read so revoked grants show immediately. */
  const pendingForbiddenProjections = new Set<string>();
  /** A candidate read again whose definition differs from the one shown; it waits like a changed record does. */
  let pendingCandidate: HostedPanelSource | null = null;
  /** Latest application asset manifest observed while panel revision stayed unchanged; waits for unsaved forms. */
  let pendingAssets: { manifest: ApplicationAssetManifest | undefined } | null = null;
  let pendingObjectRefresh = false;
  const shownToReader = options.shown ?? (() => true);
  let applying = Promise.resolve();
  let settle: () => void = () => {};
  const ready = new Promise<void>((resolve) => (settle = resolve));

  function retryPersonalState() {
    personalStateFailure.value = null;
    error.value = "";
    displayLoad.value = loading;
    void load();
  }

  function reportPanelUnavailable(failure: unknown) {
    error.value = failureText(failure);
    const personal = failure instanceof PanelPersonalStateReadError;
    personalStateFailure.value = personal ? { message: failure.message, retry: retryPersonalState } : null;
    if (displayLoad.value.status === "error") return;
    displayLoad.value = panelUnavailable(personal ? failure.cause : failure);
  }

  /**
   * Reads what this instance needs: its source and the SDK version its definition names. Whatever fails is reported
   * where the panel would have been — a page that cannot say why it is empty is worse than one that says what it could
   * not read.
   */
  async function load() {
    try {
      const read = await port.source();
      if (!active) return;
      await adopt(read);
      if (!active) return;
      if (port.mode.kind === "author") follow(read);
      // A viewer's panel is reconciled with a short read; the instance does not wait for it.
      else if (read.kind === "registered" && !port.sourceReconciled?.())
        void port.snapshot(read.panel.id).then(snapshot => { if (active) return reconcileSnapshot(snapshot); })
          .catch(failure => { if (active) reportPanelUnavailable(failure); });
    } catch (failure) {
      if (active) reportPanelUnavailable(failure);
    } finally {
      settle();
    }
  }

  /** Shows a source: its component, run in this document, whether or not its definition carries a module. */
  async function adopt(next: HostedPanelSource) {
    personalStateFailure.value = null;
    error.value = "";
    const requested = requestedState(next.panel) as PanelHostState;
    const requestedAddress = panelAddress(options.address(), requested, next.panel.manifest);
    await adoptCoded(next, requested, requestedAddress);
  }

  function validatePublicStatePatch(
    panel: HostedPanelSource["panel"],
    patch: Readonly<Record<string, RuntimeJsonValue>>,
    baseState: Readonly<Record<string, unknown>> = {},
  ): { ok: true; value: Record<string, RuntimeJsonValue> } | { ok: false; message: string } {
    const wired = new Set(options.wired?.() ?? []);
    for (const name of Object.keys(patch)) {
      if (wired.has(name)) {
        return { ok: false, message: `Panel state '${name}' is fixed by the entry and cannot be changed` };
      }
    }
    const normalized = normalizeExternalPanelStatePatch(panel.manifest, patch, baseState, { unavailableFields: [...wired] });
    return normalized.ok ? { ok: true, value: normalized.value } : { ok: false, message: normalized.message };
  }

  function mergeValidPublicStatePatches(
    panel: HostedPanelSource["panel"],
    baseState: Readonly<Record<string, unknown>>,
    patches: readonly Readonly<Record<string, RuntimeJsonValue>>[],
  ): { state: PanelHostState; applied: boolean } {
    const merged: Record<string, unknown> = { ...baseState };
    let applied = false;
    for (const patch of patches) {
      const validated = validatePublicStatePatch(panel, patch, merged);
      if (!validated.ok) continue;
      Object.assign(merged, validated.value);
      applied = true;
    }
    return { state: merged as PanelHostState, applied };
  }

  /**
   * Starts a panel in this document: its HTML split into the template its `#app` holds, the element it mounts into
   * (carrying `#app`'s own attributes) and its CSS, scoped to this instance.
   * A source adopted while the module ran replaces it: the mount that comes back late is let go.
   */
  async function adoptCoded(next: HostedPanelSource, requested: PanelHostState, requestedAddress: string) {
    const initialLive = pendingLiveState.length
      ? pendingLiveState.splice(0)
      : [...(options.liveState?.() ?? [])];
    const mergedLive = mergeValidPublicStatePatches(next.panel, requested, initialLive);
    const livePatch = mergedLive.applied;
    const mergedInitial: PanelHostState = mergedLive.state;
    const deepLinkInitial: PanelHostState = Object.fromEntries(
      Object.entries(mergedInitial).filter(([name]) => next.panel.manifest.state[name]?.deepLink),
    );
    const initialExternalEntry: PanelHostState = Object.fromEntries(
      Object.entries(requested).filter(([name]) => {
        const field = next.panel.manifest.state[name];
        return field?.external && !field.deepLink;
      }),
    );
    const effectiveAddress = livePatch ? panelAddress(options.address(), deepLinkInitial, next.panel.manifest) : requestedAddress;
    adoptedExternalAddress = requestedAddress;
    if (!replaceDirect(next, deepLinkInitial, effectiveAddress)) return;
    let preparedAssets: { html: string; style?: string; dispose(): void } | undefined;
    if (port.prepareAssets) {
      preparedAssets = await port.prepareAssets(next);
      if (!active || source.value !== next) {
        preparedAssets.dispose();
        return;
      }
      dropAssets = preparedAssets.dispose;
    }
    const disposePreparedAssets = () => {
      if (!preparedAssets) return;
      preparedAssets.dispose();
      if (dropAssets === preparedAssets.dispose) dropAssets = undefined;
    };
    let element: HTMLElement;
    let overlay: ReturnType<typeof createPanelOverlayRoot> | undefined;
    let mount: DirectPanelMount;
    try {
      const effectiveHtml = preparedAssets?.html ?? next.panel.content.html;
      const effectiveStyle = preparedAssets !== undefined ? preparedAssets.style : next.panel.content.style;
      const target = codedPanelTarget(effectiveHtml);
      element = target.element;
      const combinedCss = [target.css, effectiveStyle].filter(Boolean).join("\n");
      adoptStyle(combinedCss || undefined);
      overlay = createPanelOverlayRoot(instance, shownToReader, options.overlayContainer);
      dropOverlay = overlay.dispose;
      mount = await port.coded(next, directRun(next, mergedInitial, overlay), { element, template: target.template });
    } catch (failure) {
      overlay?.dispose();
      if (overlay && dropOverlay === overlay.dispose) dropOverlay = undefined;
      dropStyle?.();
      dropStyle = undefined;
      disposePreparedAssets();
      if (!active || source.value !== next) return;
      throw failure;
    }
    if (!active || source.value !== next) {
      mount.dispose();
      overlay.dispose();
      if (dropOverlay === overlay.dispose) dropOverlay = undefined;
      dropStyle?.();
      dropStyle = undefined;
      disposePreparedAssets();
      return;
    }
    mount.activate(bridgeOpen);
    direct.value = { element, mount };
    appliedExternalEntry = initialExternalEntry;
    if (pendingDirectAddress !== null) {
      const nextAddress = pendingDirectAddress;
      pendingDirectAddress = null;
      mount.address(nextAddress);
    }
    if (pendingLiveState.length) {
      const lateLive = pendingLiveState.splice(0);
      let base = mount.publicState();
      for (const patch of lateLive) {
        const validated = validatePublicStatePatch(next.panel, patch, base);
        if (!validated.ok) continue;
        mount.setState?.(validated.value);
        base = { ...base, ...validated.value };
      }
    }
    syncExternalEntryState();
  }

  /**
   * Takes a source to draw in this document: the same definition keeps the running instance, and anything else ends it
   * and starts over from the address the source asks for. Whether there is a new instance to start.
   */
  function replaceDirect(next: HostedPanelSource, requested: PanelHostState, requestedAddress: string) {
    const shown = source.value;
    source.value = next;
    if (direct.value && shown && candidateKey(shown) === candidateKey(next) && JSON.stringify(definitionOf(shown)) === JSON.stringify(definitionOf(next))) return false;
    if (shown) mountId.value = randomId();
    endDirect();
    state.value = requested;
    address.value = requestedAddress;
    instanceAddress = requestedAddress;
    pendingDirectAddress = null;
    instanceReady = false;
    displayLoad.value = loading;
    return true;
  }

  /** The panel's CSS, scoped to this instance; CSS that reaches outside it applies nowhere, and the author is told. */
  function adoptStyle(css: string | undefined) {
    if (!css) return;
    try {
      dropStyle = adoptPanelStyle(scopedPanelStyle(css, instance));
    } catch (failure) {
      if (!(failure instanceof PanelStyleOutsideError)) throw failure;
      notice.value = options.labels.content.styleOutside;
    }
  }

  /** What an instance in this document reports to its host. */
  function directRun(
    next: HostedPanelSource,
    requested: PanelHostState,
    overlay: Pick<ReturnType<typeof createPanelOverlayRoot>, "element" | "windowElement">,
  ): DirectPanelRun {
    const openedMount = mountId.value;
    return {
      overlayRoot: overlay.element,
      windowOverlayRoot: overlay.windowElement,
      shown: next.kind === "registered" ? shownToReader : () => active && openedMount === mountId.value && shownToReader(),
      pageKey: port.pageKey,
      url: () => address.value,
      label: () => options.label(next),
      initial: requested,
      state: stateReported,
      context: (context) => { pageContext.value = context; },
      operations: offered => (operations.value = offered),
      dirty: reportDirty,
      failed: reason => reportFrameFailure({ code: PANEL_LOAD_ERROR_CODES.scriptThrew, message: failureText(reason) }),
      ...(options.currentEntry ? { currentEntry: options.currentEntry } : {}),
      ...(options.frameState ? { frameState: options.frameState } : {}),
      ...(options.registerBackHandler ? { registerBackHandler: options.registerBackHandler } : {}),
      ...(options.navigateBack ? { navigateBack: options.navigateBack } : {}),
      ...(options.confirmLeaveUnsaved ? { confirmLeaveUnsaved: options.confirmLeaveUnsaved } : {}),
      ...(options.currentUser ? { currentUser: options.currentUser } : {}),
      ...(options.overlayContainer ? { overlayContainer: options.overlayContainer } : {}),
    };
  }

  function endDirect() {
    direct.value?.mount.dispose();
    direct.value = null;
    dropOverlay?.();
    dropOverlay = undefined;
    appliedExternalEntry = {};
    dropStyle?.();
    dropStyle = undefined;
    dropAssets?.();
    dropAssets = undefined;
    notice.value = "";
  }

  function candidateKey(shown: HostedPanelSource | null) {
    if (shown?.kind === "candidate") return JSON.stringify([shown.kind, shown.workspace.id, shown.workspace.ref]);
    if (shown?.kind === "app-candidate") return JSON.stringify([shown.kind, shown.app.id, shown.app.ref, shown.app.entryId]);
  }

  /** What decides how a source is drawn: its content and declaration, not its revision or identity. */
  function definitionOf(shown: HostedPanelSource) {
    return {
      content: shown.panel.content,
      manifest: shown.panel.manifest,
      ...(shown.applicationAssets && { applicationAssets: shown.applicationAssets }),
    };
  }

  /**
   * The instance reported its state at an address: a report for an address since replaced is stale. The first says the
   * instance runs — what waited for that (a definition change, a refresh, an address the page moved to) happens now.
   */
  function stateReported(next: PanelHostState, fromAddress: string) {
    if (fromAddress !== instanceAddress) return;
    if (!instanceReady) {
      instanceReady = true;
      displayLoad.value = { status: "ready" };
      void applyPending();
      if (pendingObjectRefresh) {
        pendingObjectRefresh = false;
        refresh(null);
      }
      if (source.value && panelAddress(options.address(), requestedState(source.value.panel), source.value.panel.manifest) !== adoptedExternalAddress && syncAddress()) return;
    }
    const deepLinkOnly = source.value
      ? Object.fromEntries(Object.entries(next).filter(([name]) => source.value!.panel.manifest.state[name]?.deepLink))
      : next;
    reportState(deepLinkOnly);
  }

  /** The instance's deep-linkable state changed: the address carries it. */
  function reportState(next: PanelHostState) {
    state.value = next;
    address.value = panelAddress(options.address(), next, source.value?.panel.manifest);
  }

  function normalizedAssets(manifest: ApplicationAssetManifest | undefined): ApplicationAssetManifest | undefined {
    return manifest && Object.keys(manifest).length > 0 ? manifest : undefined;
  }

  function panelUsesApplicationAssets(shown: HostedPanelSource): boolean {
    return shown.applicationAssets !== undefined || scanPanelContentAssetReferences(shown.panel.content).all.length > 0;
  }

  function withReplacedAssets(
    shown: Extract<HostedPanelSource, { kind: "registered" }>,
    panel: ProductPanel,
    assets: ApplicationAssetManifest | undefined,
  ): HostedPanelSource {
    const { applicationAssets: _previousAssets, ...base } = shown;
    const nextAssets = normalizedAssets(assets);
    return {
      ...base,
      panel,
      ...(nextAssets ? { applicationAssets: nextAssets } : {}),
    } as HostedPanelSource;
  }

  function queueChangedAssets(
    shown: Extract<HostedPanelSource, { kind: "registered" }>,
    manifest: ApplicationAssetManifest | undefined,
  ): boolean {
    const nextAssets = normalizedAssets(manifest);
    const currentAssets = normalizedAssets(shown.applicationAssets);
    if (JSON.stringify(nextAssets ?? null) === JSON.stringify(currentAssets ?? null)) return false;
    pendingAssets = { manifest: nextAssets };
    return true;
  }

  /** The instance holds unsaved changes, or no longer does: a definition change waits for them. */
  function reportDirty(now: boolean) {
    dirty.value = now;
    if (!now && (pending.size || pendingForbiddenProjections.size || pendingCandidate || pendingAssets)) void applyPending();
  }

  function snapshotRevisions(snapshot: PanelDefinitionSnapshot): ProductDefinitionRevision[] {
    return [
      { kind: "panel", ...snapshot.panel },
      ...snapshot.projections.map(projection => ({ kind: "projection" as const, ...projection })),
    ];
  }

  function reconcileSnapshot(snapshot: PanelDefinitionSnapshot) {
    const shown = source.value;
    for (const id of Object.keys(snapshot.unavailableProjections ?? {})) pendingForbiddenProjections.add(id);
    if (shown && snapshot.members) {
      for (const member of snapshot.members) {
        if (member.status !== "forbidden" || member.memberPath.length !== 1) continue;
        const declaration = shown.panel.manifest.members[member.memberPath[0]!.member];
        if (declaration && "projectionId" in declaration.target) {
          pendingForbiddenProjections.add(declaration.target.projectionId);
        }
      }
    }
    return advance(snapshotRevisions(snapshot));
  }

  /** A registered panel and its projections; a candidate has no panel record, only the registered projections it names. */
  function targetsOf(shown: HostedPanelSource): ProductDefinitionTarget[] {
    return [
      ...(shown.kind === "registered" ? [{ kind: "panel" as const, id: shown.panel.id }] : []),
      ...projectionIdsOf(shown).map(id => ({ kind: "projection" as const, id })),
    ];
  }

  function advance(revisions: readonly ProductDefinitionRevision[]) {
    for (const revision of revisions) {
      const key = `${revision.kind}:${revision.id}`;
      if ((pending.get(key)?.revision ?? 0) < revision.revision) pending.set(key, revision);
    }
    return applyPending();
  }

  // Serialize definition adoption. While a form is dirty even a projection reload may replace its component.
  function applyPending() {
    applying = applying.then(async () => {
      const shown = source.value;
      if (!active || !instanceReady || dirty.value || !shown) return;
      if (pendingCandidate) {
        const next = pendingCandidate;
        pendingCandidate = null;
        await adopt(next);
        author?.replace(targetsOf(next));
        return;
      }
      if (shown.kind === "registered") {
        const key = `panel:${shown.panel.id}`;
        if ((pending.get(key)?.revision ?? 0) > shown.panel.revision) {
          const loaded = await port.panel(shown.panel.id);
          if (!active || source.value !== shown || dirty.value) return;
          if (loaded.panel.revision < pending.get(key)!.revision) return;
          pending.delete(key);
          pendingAssets = null;
          const next = withReplacedAssets(shown, loaded.panel, loaded.applicationAssets);
          await adopt(next);
          author?.replace(targetsOf(next));
          if (!active || !instanceReady || dirty.value || source.value !== next) return;
        } else if (pendingAssets !== null) {
          const nextAssets = pendingAssets.manifest;
          pendingAssets = null;
          const next = withReplacedAssets(shown, shown.panel, nextAssets);
          await adopt(next);
          if (!active || !instanceReady || dirty.value || source.value !== next) return;
        }
      }
      const current = source.value;
      if (!current) return;
      const projectionIds = new Set(projectionIdsOf(current, true));
      const directProjections = new Map<string, { id: string; revision?: number }>();
      for (const revision of pending.values()) {
        if (revision.kind === "projection" && projectionIds.has(revision.id)) {
          directProjections.set(revision.id, { id: revision.id, revision: revision.revision });
        }
      }
      for (const id of pendingForbiddenProjections) {
        if (projectionIds.has(id)) directProjections.set(id, { id });
      }
      pending.clear();
      pendingForbiddenProjections.clear();
      const projections = [...directProjections.values()];
      if (!projections.length) return;
      direct.value?.mount.projectionsChanged(projections);
    }).catch(failure => { if (active) reportPanelUnavailable(failure); });
    return applying;
  }

  /** A viewer coming back reconciles the registered panel's revisions and current asset manifest with a short read. */
  async function restore(shown: Extract<HostedPanelSource, { kind: "registered" }>) {
    try {
      const checkAssets = Boolean(port.applicationAssets && panelUsesApplicationAssets(shown));
      const [snapshot, nextAssets] = await Promise.all([
        port.snapshot(shown.panel.id),
        checkAssets ? port.applicationAssets!() : Promise.resolve(undefined),
      ]);
      if (!active) return;
      if (checkAssets) queueChangedAssets(shown, nextAssets);
      await reconcileSnapshot(snapshot);
    } catch (failure) {
      if (active) reportPanelUnavailable(failure);
    }
  }

  /**
   * An author coming back to a candidate preview reads the workspace again: its files may have changed meanwhile. A
   * changed definition waits for an unsaved form like a changed record does. The run's execution context is fixed when
   * it starts, so a test context started since takes reopening the preview.
   */
  async function rereadCandidate(shown: HostedPanelSource) {
    try {
      const next = await port.source();
      if (!active) return;
      if (candidateKey(next) !== candidateKey(shown) || JSON.stringify(definitionOf(next)) !== JSON.stringify(definitionOf(shown))) {
        pendingCandidate = next;
        await applyPending();
      }
      if (active) refresh(null);
    } catch (failure) {
      if (active) reportPanelUnavailable(failure);
    }
  }

  /** An author's instance follows its definitions on the document's stream while it is shown, and only then. */
  function follow(shown: HostedPanelSource) {
    if (shownToReader()) author = port.mode.kind === "author" ? port.mode.definitions.observe(targetsOf(shown), advance, reportPanelUnavailable) : undefined;
  }

  /**
   * The document came back to the foreground with this page shown: the objects it shows are read again, and a viewer's
   * definition revisions are checked beside that read; a changed definition is adopted as any is, never over an unsaved
   * form.
   */
  function resume(shown: HostedPanelSource) {
    if (shown.kind !== "registered") {
      void rereadCandidate(shown);
      return;
    }
    refresh(null);
    if (port.mode.kind === "view") void restore(shown);
  }

  /** Whether the instance may ask the platform for anything while its page is shown. */
  function openBridge(open: boolean) {
    bridgeOpen = open;
    direct.value?.mount.activate(open);
  }

  /**
   * A kept page shown again. It is in view at once, but reads nothing until the host has checked the page is
   * still the reader's — its use relation, and the current definitions the reader may use, read side by side. Then the
   * objects it shows are read again, whether or not anything changed, and a changed definition is adopted as any is. A
   * relation withdrawn or bound elsewhere ends the instance; a refused check is shown where the panel is.
   */
  async function reopen(shown: HostedPanelSource) {
    if (shown.kind !== "registered") {
      openBridge(true);
      follow(shown);
      void rereadCandidate(shown);
      return;
    }
    try {
      const checkAssets = Boolean(port.applicationAssets && panelUsesApplicationAssets(shown));
      const [current, snapshot, nextAssets] = await Promise.all([
        port.current ? port.current() : true,
        port.mode.kind === "view" ? port.snapshot(shown.panel.id) : undefined,
        checkAssets ? port.applicationAssets!() : Promise.resolve(undefined),
      ]);
      if (!active || !shownToReader()) return;
      if (!current) {
        options.withdrawn?.();
        return;
      }
      const assetsChanged = checkAssets && queueChangedAssets(shown, nextAssets);
      // Recover a kept instance whose previous mount failed instead of leaving it permanently poisoned.
      if ((error.value !== "" || displayLoad.value.status === "error") && !direct.value) {
        const recovered = checkAssets ? withReplacedAssets(shown, shown.panel, nextAssets) : shown;
        pendingAssets = null;
        await adopt(recovered);
        if (!active || !shownToReader()) return;
      }
      openBridge(true);
      options.reopened?.();
      follow(shown);
      refresh(null);
      if (snapshot) await reconcileSnapshot(snapshot);
      else if (assetsChanged) await applyPending();
    } catch (failure) {
      if (active) reportPanelUnavailable(failure);
    }
  }

  watch(shownToReader, now => {
    const shown = source.value;
    if (!shown) return;
    if (now) {
      // Deliver any new external address immediately so the kept instance can enter loading state before reopen's
      // permission/snapshot check finishes instead of flashing the previously viewed record.
      syncAddress();
      void reopen(shown);
      return;
    }
    author?.close();
    author = undefined;
    openBridge(false);
  });
  const stopVisibility = onDocumentVisibility(visible => {
    const shown = source.value;
    if (visible && shown && shownToReader()) resume(shown);
  });
  void load();
  onScopeDispose(() => {
    active = false;
    stopVisibility();
    author?.close();
  });

  function refresh(target: PanelObjectIdentity | null, affected?: PanelOperationAffected, operation?: PanelCompletedOperation) {
    const scopedOperation = source.value?.kind === "registered" && operation?.panelId === source.value.panel.id
      ? operation : undefined;
    if (!instanceReady) pendingObjectRefresh = true;
    else direct.value?.mount.refresh(target, affected, scopedOperation);
  }

  function requestedState(panel: HostedPanelSource["panel"]) {
    const fromAddress = normalizePanelDeepLinkState(panel.manifest, options.initial());
    for (const name of options.wired?.() ?? []) delete fromAddress[name];
    return { ...fromAddress, ...entryState(panel) };
  }

  function entryState(panel: HostedPanelSource["panel"], externalOnly = false): PanelHostState {
    return Object.fromEntries(Object.entries(options.entryInputs?.() ?? {}).filter(([name, value]) => {
      const field = panel.manifest.state[name];
      return value !== undefined && field?.external && (!externalOnly || !field.deepLink);
    }));
  }

  function syncExternalEntryState() {
    if (!source.value || !direct.value) return;
    const panel = source.value.panel;
    const next = entryState(panel, true);
    const patch: Record<string, RuntimeJsonValue> = {};
    for (const [name, value] of Object.entries(next)) {
      if (!Object.hasOwn(appliedExternalEntry, name) || JSON.stringify(appliedExternalEntry[name]) !== JSON.stringify(value)) {
        patch[name] = value as RuntimeJsonValue;
      }
    }
    for (const name of Object.keys(appliedExternalEntry)) {
      if (!Object.hasOwn(next, name)) {
        const field = panel.manifest.state[name];
        if (field) patch[name] = (field.default ?? null) as RuntimeJsonValue;
      }
    }
    appliedExternalEntry = next;
    if (Object.keys(patch).length) direct.value.mount.setState?.(patch);
  }

  function syncAddress(): boolean {
    const shown = source.value;
    if (!shown) return false;
    const requested = panelAddress(options.address(), requestedState(shown.panel), shown.panel.manifest);
    if (error.value !== "" || displayLoad.value.status === "error") {
      if (requested === address.value) return false;
      if (!direct.value) {
        void adopt(shown).catch(failure => {
          if (active) reportPanelUnavailable(failure);
        });
        return true;
      }
      error.value = "";
      displayLoad.value = { status: "ready" };
      instanceReady = true;
      tellAddress(requested);
      return true;
    }
    if (!instanceReady) return false;
    if (requested === address.value) return false;
    tellAddress(requested);
    return true;
  }
  // Compare `initial` by value like `entryInputs`: a parent re-render returning a fresh object with identical
  // contents (for example `panelAddressState(page.reported)` before `@display-address` propagates) must not
  // look like an external navigation back to the old address and overwrite state the panel just reported.
  watch(
    [options.address, () => JSON.stringify(options.initial()), () => JSON.stringify(options.entryInputs?.())],
    syncAddress,
  );
  watch(() => JSON.stringify(options.entryInputs?.()), syncExternalEntryState);

  /** The instance's address changed outside it: the direct instance hears it as a call. */
  function tellAddress(next: string) {
    instanceAddress = next;
    address.value = next;
    if (direct.value) direct.value.mount.address(next);
    else pendingDirectAddress = next;
  }

  function presentationBaseState(
    manifest: HostedPanelSource["panel"]["manifest"],
    current: Readonly<Record<string, RuntimeJsonValue>>,
    targetAddress: string,
  ): Record<string, RuntimeJsonValue> {
    const wired = new Set(options.wired?.() ?? []);
    const restored = restoredPanelAddressState(targetAddress, manifest);
    for (const name of wired) delete restored[name];
    return { ...current, ...restored };
  }

  function validateState(
    patch: Readonly<Record<string, RuntimeJsonValue>>,
    targetAddress?: string,
  ): Readonly<Record<string, RuntimeJsonValue>> {
    if (!Object.keys(patch).length) return {};
    if (source.value) {
      const current = direct.value?.mount.publicState() ?? state.value;
      const base = targetAddress === undefined
        ? current
        : presentationBaseState(source.value.panel.manifest, current, targetAddress);
      const normalized = validatePublicStatePatch(source.value.panel, patch, base);
      if (!normalized.ok) throw new TypeError(normalized.message);
      return normalized.value;
    }
    for (const [name, value] of Object.entries(patch)) {
      const parsed = panelStateValueSchema.safeParse(value);
      if (!parsed.success) {
        throw new TypeError(`Invalid value for state '${name}': ${parsed.error.issues[0]?.message ?? "invalid type"}`);
      }
    }
    return { ...patch };
  }

  function presentationPatch(
    next: Parameters<PanelInstanceView["blocksNavigation"]>[0],
    manifest: HostedPanelSource["panel"]["manifest"],
    current: Readonly<Record<string, RuntimeJsonValue>>,
  ) {
    const wired = new Set(options.wired?.() ?? []);
    const restored = next.address !== address.value && presentationAppliesAddress(
      address.value, next.address, next.state !== undefined && Object.keys(next.state).length > 0,
    ) ? restoredPanelAddressState(next.address, manifest) : {};
    const addressed = Object.fromEntries(Object.entries(restored).filter(([name]) => !wired.has(name)));
    const base = { ...current, ...addressed };
    const normalized = next.state ? normalizeExternalPanelStatePatch(manifest, next.state, base) : null;
    if (normalized && !normalized.ok) throw new TypeError(normalized.message);
    const live = normalized?.ok ? normalized.value : {};
    return Object.fromEntries(Object.entries({ ...addressed, ...live }).filter(([name, value]) =>
      Object.hasOwn(manifest.state, name) && !wired.has(name)
      && JSON.stringify(current[name]) !== JSON.stringify(value)));
  }

  function blockedForms(next: Parameters<PanelInstanceView["blocksNavigation"]>[0]): readonly BlockedUnsavedForm[] {
    if (!dirty.value || !source.value || !direct.value) return [];
    const { mount } = direct.value;
    if (!mount.findBlockedForms) return [];
    const patch = presentationPatch(next, source.value.panel.manifest, mount.publicState());
    if (!Object.keys(patch).length) return [];
    return mount.findBlockedForms(patch);
  }

  function blocksNavigation(next: Parameters<PanelInstanceView["blocksNavigation"]>[0]): boolean {
    return blockedForms(next).length > 0;
  }

  async function guardNavigation(next: Parameters<PanelInstanceView["blocksNavigation"]>[0]): Promise<boolean> {
    if (!dirty.value || !source.value || !direct.value) return true;
    const { mount } = direct.value;
    const patch = presentationPatch(next, source.value.panel.manifest, mount.publicState());
    if (!Object.keys(patch).length) return true;
    if (mount.requestStateChange) {
      const result = await mount.requestStateChange(patch, { source: "human" });
      return result.ok;
    }
    if (blockedForms(next).length === 0) return true;
    return options.confirmLeaveUnsaved ? options.confirmLeaveUnsaved() : true;
  }

  async function guardAgentPresentation(
    next: Parameters<PanelInstanceView["blocksNavigation"]>[0],
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly blockedForms: readonly BlockedUnsavedForm[] }> {
    if (!dirty.value || !source.value || !direct.value) return { ok: true };
    const { mount } = direct.value;
    const patch = presentationPatch(next, source.value.panel.manifest, mount.publicState());
    if (!Object.keys(patch).length) return { ok: true };
    if (mount.checkAgentStateChange) {
      return mount.checkAgentStateChange(patch);
    }
    const blocked = blockedForms(next);
    return blocked.length > 0 ? { ok: false, blockedForms: blocked } : { ok: true };
  }

  function presentationAddress(next: string, patch: Readonly<Record<string, RuntimeJsonValue>>): string {
    if (!dirty.value || !source.value) return next;
    const { manifest } = source.value.panel;
    const current = direct.value?.mount.publicState() ?? state.value;
    const normalized = normalizeExternalPanelStatePatch(manifest, patch, presentationBaseState(manifest, current, next));
    if (!normalized.ok) throw new TypeError(normalized.message);
    const overrides = Object.entries(normalized.value).filter(([name]) => manifest.state[name]?.deepLink);
    if (overrides.length === 0) return next;
    const hashAt = next.indexOf("#");
    const path = hashAt === -1 ? next : next.slice(0, hashAt);
    const hash = hashAt === -1 ? "" : next.slice(hashAt);
    return panelAddress(path, { ...panelAddressState(path, manifest), ...Object.fromEntries(overrides) }, manifest) + hash;
  }

  function applyState(patch: Readonly<Record<string, RuntimeJsonValue>>) {
    if (!Object.keys(patch).length) return;
    if (!source.value || !direct.value) {
      pendingLiveState.push({ ...patch });
      return;
    }
    const validated = validatePublicStatePatch(source.value.panel, patch, direct.value.mount.publicState());
    if (!validated.ok) return;
    if (!direct.value.mount.setState) {
      throw new Error("This panel mount does not support live state updates");
    }
    direct.value.mount.setState(validated.value);
  }

  function reportFrameFailure(failure: NonNullable<DisplayLoad["error"]>) {
    error.value = failure.message;
    displayLoad.value = { status: "error", error: failure };
  }

  onScopeDispose(() => {
    endDirect();
  });

  return {
    source,
    pageContext,
    state,
    address,
    operations,
    error,
    personalStateFailure,
    displayLoad,
    dirty,
    ready,
    refresh,
    direct,
    instance,
    mountId,
    notice,
    validateState,
    applyState,
    blockedForms,
    blocksNavigation,
    guardNavigation,
    guardAgentPresentation,
    presentationAddress,
    fillForm(request) {
      if (!direct.value?.mount.fillForm) {
        return Promise.resolve({
          ok: false,
          reason: "form_not_ready",
          ...(request.member ? { member: request.member } : {}),
          ...(request.memberPath ? { memberPath: request.memberPath } : {}),
          message: "The panel is not mounted and ready for form filling.",
        });
      }
      return direct.value.mount.fillForm(request);
    },
    executeAction(request) {
      if (!direct.value?.mount.executeAction) {
        return Promise.resolve({
          ok: false,
          reason: "action_not_ready",
          operation: request.operation,
          message: "The panel is not mounted and ready for actions.",
        });
      }
      return direct.value.mount.executeAction(request);
    },
    snapshotMeta() {
      return {
        mountId: mountId.value,
        ...(direct.value?.mount.snapshotMeta?.() ?? {}),
      };
    },
    isLoading() {
      if (displayLoad.value.status === "error") return false;
      if (displayLoad.value.status === "loading" || !direct.value) return true;
      return direct.value.mount.isLoading?.() ?? false;
    },
    invoke(id, input) {
      if (!direct.value) return Promise.reject(new Error(options.labels.notStarted));
      return direct.value.mount.invoke(id, input);
    },
  };
}
