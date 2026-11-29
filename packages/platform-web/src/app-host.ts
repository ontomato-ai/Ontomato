import type { AppExecutionContext } from "@ontomato/contracts/execution-context";
import {EXECUTION_CONTEXT_HEADER,previewExecutionContextHeader} from '@ontomato/contracts/execution-context';
import { watch,h,type App } from "vue";
import { confirmDanger } from "@ontomato/platform-shell";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { APPLICATION } from "@ontomato/contracts/platform-object-types";
import { HOME_PREFERENCES_CHANGED } from "./features/home/api";
import type { Router } from "vue-router";
import {
  APP_HOST_GLOBAL,
  type AppFrameInsets,
  type AppHost,
  type AppHostRequestInit,
  type AppHostCredential,
  type AppHostPreferences,
} from "@ontomato/contracts/app-host";
import type { PlatformPreferences } from "@ontomato/platform-admin";
import { authHost } from "@ontomato/workbench-ui/utils/auth";
import { readRuntimeConfig } from "./config";
import {fetchWorkbench,nodeApiRequest} from '@ontomato/workbench-ui';
import {invalidateProductData} from '@ontomato/contracts/product-invalidation';
import {installAppBridge} from './app-bridge';
import type {PanelObjectChange} from './panel-host';
import {PANEL_LIVE_READS_PATH,productPanelLiveReadsRequestSchema,type AppCandidatePanelSource,type CandidatePanelSource,type PanelCandidateOperationSource,type ProductPanelLiveReadItem,type ProductPanelReadSource} from '@ontomato/contracts/panel-host';
import {observePlatformPanelLiveRead} from './panel-live-reads';
import type {PanelManifest} from '@ontomato/contracts/panel-manifest';
import {METRIC_CHART_COMPONENT,productProjectionResponseSchema} from '@ontomato/contracts/product-panels';
import {chartProjectionSourceSends,clientSends} from '@ontomato/contracts/panel-client-requests';
import {panelHumanOperationDispatchResponseSchema,panelHumanOperationPreparationSchema,type PanelHumanOperationConfirmation,type PanelUseRef} from '@ontomato/contracts/panel-agent';
import type {PanelOperationImpact} from '@ontomato/contracts/panel-operations';
import {panelUploadSize} from '@ontomato/contracts/panel-upload';
import {projectionBindingKeys} from '@ontomato/contracts/panel-projection';
import type {AppBridgeConfirmPanelOperation,AppBridgeConfirmPanelOperationResult,AppBridgeExpandPageComposer} from '@ontomato/contracts/app-bridge';
import type {PanelConversationEntry} from '@ontomato/contracts/panel-conversation-entry';
import {servePageComposerKey,type PageComposerExpand,type PageComposerRequest,type ServePageComposer} from '@ontomato/agent-shell-ui';

const executionBindings = new WeakMap<object, AppExecutionContext>();
const publishedFrames=new WeakMap<object,string>();
/**
 * One panel instance's frame, in a panel application (`entry.renderer` is `panels`) or in an author's candidate preview.
 * Such an application has no published record and no build of its own: its pages are use relations of shared panels. Its
 * frame is narrowed by what the panel declares, as a published application's frame is by its publication: the
 * projections its declaration names and the requests the SDK clients their bindings reach send
 * (`@ontomato/contracts/panel-client-requests`). Nothing else leaves it.
 */
interface PanelFrame {
  /**
   * What the bridge binds the frame's port to: the panel application's ID, or the candidate's workspace. A frame of one
   * is never mistaken for a frame of another.
   */
  bridgeIdentity: string;
  /**
   * Whether the frame may ask the platform for anything now. A frame kept for a page the reader left may not: the bridge
   * refuses its requests, navigations and mounts and closes its streams, until its host has checked the page again.
   */
  open: boolean;
  /** The use relation's page key. */
  pageKey: string;
  /**
   * For a registered panel, the application use the frame shows and the page's port for what changed; an author's
   * candidate preview confirms within its candidate source. A registered intent's changes go to this port.
   */
  registered?: { use: PanelUseRef; changed: (change: PanelObjectChange) => void };
  /**
   * The projection each member of the panel's declaration places, by member key; a member placing a panel, or one chosen
   * from state, has none. A conversation entry and an operation (`<member>.<operation>`) are asked for by member key.
   */
  memberProjections: ReadonlyMap<string,string>;
  /**
   * Every projection the panel's declaration names, with the binding of its current record once the frame has read it
   * through this host. The record is Node's, read with the reader's credential, so the binding is the owner's, not the
   * frame's word; a projection read again after its definition changed brings its new bindings — a graph's edges
   * included.
   */
  bindings: Map<string,readonly string[]|null>;
  /**
   * The projections this frame has read as MetricCharts, by ID. Only their chart sources are this frame's to read or
   * redraw; the owner still checks use and edit.
   */
  charts: Set<string>;
  /**
   * The conversation entries of the projections this frame has read, by projection ID: the owner's record declares the
   * one agent target and sentence its entry may put into the page's composer.
   */
  conversationEntries: Map<string,PanelConversationEntry>;
  /**
   * The host-bound placement for member reads and candidate operation requests.
   */
  readSource: ProductPanelReadSource;
}
const panelFrames=new WeakMap<object,PanelFrame>();
const PANEL_READ='/product-panels/read';
const PANEL_LIVE_READ=PANEL_LIVE_READS_PATH;
const PROJECTION_READ=/^\/product-projections\/([^/?]+)$/;
const executionListeners = new WeakMap<object, Set<(context: AppExecutionContext) => void>>();
const frameInsets = new WeakMap<object, AppFrameInsets>();
const insetListeners = new WeakMap<object, Set<(insets: AppFrameInsets) => void>>();
const NO_INSETS: AppFrameInsets = { bottom: 0 };
let bridge:ReturnType<typeof installAppBridge>|undefined;
/**
 * Mounted after the shell installs its context, router and identity providers. The composers the shell draws register
 * here (`servePageComposerKey`), so a panel frame's conversation entry reaches the one on screen.
 */
export function installProductEmbedding(app:App){
  app.provide(servePageComposerKey,servePageComposer);
  const host=(window as Window & {[APP_HOST_GLOBAL]?:AppHost})[APP_HOST_GLOBAL];
  if(!host)return;
  // The bridge answers a frame as the application it was registered under: a published application's, or a panel
  // application's.
  bridge?.dispose();bridge=installAppBridge(app,host,source=>publishedFrames.get(source)??panelFrames.get(source)?.bridgeIdentity,source=>panelFrames.get(source)?.open??true,expandPageComposer,confirmPanelOperation);
}
function assertFrameBinding(previous: AppExecutionContext | undefined, next: AppExecutionContext) {
  if(previous && previous.kind!==next.kind)
    throw new Error("Reload the preview frame to change its execution context");
}
/** Register before the frame runs. Updating its ID requires a new frame. */
function registerFrame(source: object, context: AppExecutionContext) {
  assertFrameBinding(executionBindings.get(source),context);
  executionBindings.set(source, context);
  return {
    update(next: AppExecutionContext) {
      const previous=executionBindings.get(source);
      assertFrameBinding(previous,next);
      executionBindings.set(source,next);
      for(const listener of executionListeners.get(source) ?? []) listener(next);
    },
    /** The room the shell's own controls now cover over the frame. */
    setInsets(insets: AppFrameInsets) {
      frameInsets.set(source, insets);
      for (const listener of insetListeners.get(source) ?? []) listener(insets);
    },
    // Keep the last binding until the Window is collected: detached frames must never become live.
    dispose() { executionListeners.delete(source); insetListeners.delete(source); },
  };
}

export function registerBuildPreview(source: object, context: AppExecutionContext) {
  if(context.kind!=="preview") throw new Error("A preview requires a preview binding");
  return registerFrame(source,context);
}
/** Published application frames explicitly select live execution through this module. */
export function registerLiveFrame(source: object,applicationId?:string) {
  if(applicationId)publishedFrames.set(source,applicationId);
  const binding=registerFrame(source,{kind:"live"});
  return ()=>{bridge?.disposeFrame(source);publishedFrames.delete(source);binding.dispose();};
}

type PanelDeclaration = { pageKey: string; manifest: PanelManifest };

function registerDeclaredFrame(source: object, bridgeIdentity: string, panel: PanelDeclaration, context: AppExecutionContext, open: boolean, readSource: ProductPanelReadSource, registered?: PanelFrame["registered"]) {
  const memberProjections=new Map(Object.entries(panel.manifest.members).flatMap(([member,{target}])=>'projectionId' in target?[[member,target.projectionId] as const]:[]));
  const frame:PanelFrame={bridgeIdentity,open,pageKey:panel.pageKey,registered,memberProjections,conversationEntries:new Map(),bindings:new Map([...memberProjections.values()].map(id=>[id,null])),charts:new Set(),readSource};
  panelFrames.set(source,frame);
  const binding=registerFrame(source,context);
  return {
    dispose(){bridge?.disposeFrame(source);panelFrames.delete(source);binding.dispose();},
    open(next:boolean){
      frame.open=next;
      if(next)bridge?.resumeFrame(source);
      else bridge?.pauseFrame(source);
    },
  };
}

/**
 * The frame one panel instance runs in, as a live frame of the panel application whose page shows it, narrowed by the
 * panel's declaration. The panel host draws it sandboxed with scripts only, so it speaks the message bridge, and
 * registers it as soon as the frame exists, before the panel's module can ask to connect.
 */
export function registerPanelFrame(source: object,use: PanelUseRef,panel:PanelDeclaration,open: boolean,changed:(change:PanelObjectChange)=>void) {
  return registerDeclaredFrame(source,use.applicationId,panel,{kind:"live"},open,{kind:"registered",...use},{use,changed});
}

/**
 * The frame of an author's candidate preview: narrowed by the candidate's declaration like any panel frame, and running
 * on its workspace's preview context — never live. Its requests carry that context to their owners, which accept
 * them only where they declared support for preview data or definition-only reads.
 */
export function registerCandidateFrame(source: object,workspace:CandidatePanelSource["workspace"],panel:PanelDeclaration,open: boolean) {
  return registerDeclaredFrame(source,`workspace:${workspace.id}`,panel,{kind:"preview"},open,{kind:"candidate",workspace});
}
export function registerAppCandidateFrame(source: object,app:AppCandidatePanelSource["app"],panel:PanelDeclaration,open: boolean) {
  return registerDeclaredFrame(source,`preview:${app.id}`,panel,{kind:"preview"},open,{kind:"app-candidate",app});
}
/** Refuses, before anything is sent, a request of a panel's frame that its declaration does not cover. */
function admitPanelRequest(panel:PanelFrame,method:string,path:string,service:string,body:BodyInit|null|undefined){
  // Node's one read entry, which checks the member, its data and the reader itself: what the frame asks it is read as
  // the frame's own source, which the host has put in.
  if(service===''&&method==='POST'&&(path===PANEL_READ||path===PANEL_LIVE_READ))return;
  if(service===''&&method==='GET'){
    const projection=PROJECTION_READ.exec(path);
    if(projection&&panel.bindings.has(decodeURIComponent(projection[1]!)))return;
  }
  if(chartProjectionSourceSends(panel.charts,method,service,path))return;
  // A request about one object of a binding (the metric a MetricView binding names) is checked against its JSON body.
  const decoded:unknown=typeof body==='string'&&body?JSON.parse(body):undefined;
  const bindings=[...panel.bindings.values()].flatMap(keys=>keys??[]);
  if(!clientSends(bindings,method,service,path,decoded))throw new Error("Outside what this panel's projections declare");
}

/** The iframe supplies the member and call. Its Window registration supplies the operation's candidate. */
function frameOperationRequest(panel: PanelFrame, method: string, path: string, init: RequestInit) {
  const descriptor = method === "GET" && path.split("?")[0] === "/panel-operations/descriptor";
  const prepare = method === "POST" && path === "/panel-operations/intents";
  if (!descriptor && !prepare) return;
  const query = new URLSearchParams(path.split("?")[1]);
  const fields = descriptor ? Object.fromEntries(query) : JSON.parse(String(init.body));
  if ("source" in fields) throw new Error("A panel frame cannot choose an operation source");
  const source = panel.readSource;
  if (source.kind !== "candidate" && source.kind !== "app-candidate") return;
  if ("applicationId" in fields || "useId" in fields || "root" in fields)
    throw new Error("A candidate has no registered application use");
  if (descriptor) {
    const bound = new URLSearchParams({
      operationId: fields.operationId, memberPath: fields.memberPath, source: JSON.stringify(source),
    });
    return { path: `/panel-operations/descriptor?${bound}`, init };
  }
  return { path, init: { ...init, body: JSON.stringify({ ...fields, source }) } };
}

/** A frame's read at Node's read entry, as its own source: the frame names the member, its datum and its values, never where it reads. */
function readAsFrame(panel:PanelFrame,body:BodyInit|null|undefined){
  const asked=typeof body==='string'?JSON.parse(body):undefined;
  if(!asked||typeof asked!=='object'||'source' in asked)throw new Error('A panel frame names its member and datum, not where it reads');
  return JSON.stringify({...asked,source:panel.readSource});
}

/** A frame's continuous observations, each read as the frame's own source and merged into the page's one transport. */
function liveReadsAsFrame(panel:PanelFrame,body:BodyInit|null|undefined){
  const asked=typeof body==='string'?JSON.parse(body):undefined;
  if(!asked||typeof asked!=='object'||!Array.isArray((asked as {reads?:unknown}).reads))throw new Error('A panel frame names its members and data, not where they read');
  if((asked as {reads:unknown[]}).reads.some(read=>!read||typeof read!=='object'||'source' in read))throw new Error('A panel frame names its member and datum, not where it reads');
  return productPanelLiveReadsRequestSchema.parse({
    ...asked,
    reads:(asked as {reads:Record<string,unknown>[]}).reads.map(read=>({...read,source:panel.readSource})),
  }).reads;
}

/** The frame-facing stream of its own continuous observations; the server transport behind it is shared by the page. */
function frameLiveReadResponse(
  reads: readonly ProductPanelLiveReadItem[],
  execution: AppExecutionContext["kind"],
  signal: AbortSignal | undefined,
  registerComplete: NonNullable<AppHostRequestInit["registerLiveReadCompletion"]>,
) {
  const encoder = new TextEncoder();
  type PendingBatch = {
    position: string | number | undefined;
    resolve(): void;
    reject(reason: Error): void;
  };
  const members = reads.map(read => ({
    read, stop: undefined as (() => void) | undefined, pending: undefined as PendingBatch | undefined,
  }));
  let closed = false;
  let active = reads.length;
  function cancelBatch(member: typeof members[number]) {
    member.pending?.reject(new DOMException("Frame observation ended", "AbortError"));
    member.pending = undefined;
  }
  function release() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    for (const member of members) {
      member.stop?.();
      cancelBatch(member);
    }
  }
  let close: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.throwIfAborted();
      const send = (frame: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      close = () => {
        if (closed) return;
        release();
        controller.close();
      };
      registerComplete(({ index, memberPath, position, error }) => {
        if (closed) return;
        const member = members[index];
        const batch = member?.pending;
        if (!member || !batch || batch.position !== position || JSON.stringify(member.read.memberPath) !== JSON.stringify(memberPath)) {
          throw new Error("Live read completion does not match the pending member batch");
        }
        member.pending = undefined;
        if (error === undefined) batch.resolve();
        else batch.reject(new Error(error));
      });
      members.forEach((member, index) => {
        const deliver = (frame: unknown, position: string | number | undefined) => new Promise<void>((resolve, reject) => {
          member.pending = { position, resolve, reject };
          send(frame);
        });
        member.stop = observePlatformPanelLiveRead(member.read, {
          append: (items, position, gap) => deliver({ kind: "append", index, items, position, ...(gap ? { gap } : {}) }, position),
          value: (response, position) => deliver({ kind: "value", index, response, ...(position !== undefined ? { position } : {}) }, position),
          end: response => {
            cancelBatch(member);
            send({ kind: "status", index, response });
            active -= 1;
            if (active === 0) close();
          },
        }, execution);
      });
      signal?.addEventListener("abort", close, { once: true });
    },
    cancel: release,
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * What a panel's frame learns from a read it made: a projection's current binding, which admits the requests of the
 * client it reaches.
 */
async function relayToPanel(panel:PanelFrame,method:string,path:string,service:string,response:Response){
  if(!response.ok||service!==''||method!=='GET')return response;
  const projection=PROJECTION_READ.exec(path);
  if(projection){
    const id=decodeURIComponent(projection[1]!);
    // Its bindings are what its declared reads reach.
    const record=productProjectionResponseSchema.parse(await response.clone().json()).projection;
    panel.bindings.set(id,projectionBindingKeys(record));
    if(record.componentId===METRIC_CHART_COMPONENT)panel.charts.add(id);
    else panel.charts.delete(id);
    if(record.conversationEntry)panel.conversationEntries.set(id,record.conversationEntry);
    else panel.conversationEntries.delete(id);
    return response;
  }
  return response;
}
/** The composers shown now, in the order they were shown; the last one is the page's. */
const composers:PageComposerExpand[]=[];
/**
 * A composer the reader sees registers how it expands while it is shown, and calls the returned function when it goes.
 * The one shown last answers; once it goes, the one before it does again. The composer alone expands, selects among its
 * page's candidates and applies its declared click behavior.
 */
export const servePageComposer:ServePageComposer=expand=>{
  composers.push(expand);
  return ()=>{const index=composers.lastIndexOf(expand);if(index>=0)composers.splice(index,1);};
};
/**
 * A panel frame asks to expand its page's composer for one of its members (the message's `slot` is the member key). It
 * gets exactly the agent target and sentence the member's projection declares in the owner's record, as this host read
 * it; a frame naming anything else is refused before the composer hears of it.
 */
function expandPageComposer(source:object,{slot,...asked}:AppBridgeExpandPageComposer){
  if(asked.submit||asked.newSession)throw new Error('This conversation entry requires a reader click in the platform document');
  const panel=panelFrames.get(source);
  const projectionId=panel?.memberProjections.get(slot);
  const declared=projectionId===undefined?undefined:panel!.conversationEntries.get(projectionId);
  // Both sides are parsed by the same schema, so their keys come in the same order.
  if(!declared||JSON.stringify(declared)!==JSON.stringify(asked))throw new Error('This conversation entry is not declared by the panel');
  // A preview frame's entry opens the preview's own conversation, whichever composer on the page takes it.
  return expandDeclaredComposer({ ...declared, slot, ...(executionContext(source).kind==='preview'&&{preview:true as const}) });
}
/**
 * Expands the page's composer, the one shown last, with a conversation entry a panel's member declares: a frame's once
 * this host has checked it against the record it read, a directly drawn panel's as the platform read it.
 */
export function expandDeclaredComposer(entry:PageComposerRequest){
  const expand=composers.at(-1);
  if(!expand)throw new Error('This page has no composer');
  return expand(entry);
}
/** Read the frozen intent in the placement registered for this Window before asking for confirmation. */
async function confirmPanelOperation(source:object,{intentId}:AppBridgeConfirmPanelOperation):Promise<AppBridgeConfirmPanelOperationResult>{
  const panel=panelFrames.get(source);
  if(!panel)throw new Error('This operation is not declared by the panel');
  const locator = panel.readSource;
  if (locator.kind === "candidate" || locator.kind === "app-candidate") {
    // Node checks the frozen member path and local operation under this candidate on both calls.
    return confirmPanelIntent(locator, intentId, undefined, undefined, {
      beforeDispatch() {
        if (panelFrames.get(source) !== panel || !panel.open) throw new Error("This candidate is no longer shown");
      },
    });
  }
  const registered = panel.registered!;
  return confirmPanelIntent(registered.use,intentId,registered.changed,operationId=>{
    const declared=[...panel.memberProjections].some(([member,projectionId])=>operationId.startsWith(`${member}.`)
      &&operationId.length>member.length+1&&panel.bindings.get(projectionId)!=null);
    if(!declared)throw new Error('This operation is not declared by the panel');
  });
}

/** Both mounts use Node's frozen confirmation and dispatch under the same placement. */
export async function confirmPanelIntent(
  scope:PanelUseRef | PanelCandidateOperationSource,intentId:string,changed?: (change:PanelObjectChange)=>void,admit?:(operationId:string)=>void,
  options?:{onConfirmed?:()=>void;skipDialog?:boolean;appendTo?:HTMLElement;beforeDispatch?:()=>Promise<void>|void},
):Promise<AppBridgeConfirmPanelOperationResult>{
  const candidate = "kind" in scope;
  const query = new URLSearchParams(candidate ? { source: JSON.stringify(scope) } : scope);
  const headers = candidate ? { [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader } : undefined;
  const read=await nodeApiRequest(`/api/panel-operation-intents/${encodeURIComponent(intentId)}?${query}`, { headers });
  const intent=await read.json();
  if(!read.ok)throw new Error(intent.error?.message??'Operation request unavailable');
  const {operationId,label,confirmation}=panelHumanOperationPreparationSchema.parse(intent);
  admit?.(operationId);
  if(!options?.skipDialog&&confirmation.kind!=='none'&&!await askPerson(label,confirmation,options?.appendTo))return {decision:'cancel'};
  options?.onConfirmed?.();
  if (options?.beforeDispatch) await options.beforeDispatch();
  const sent=await nodeApiRequest(`/api/panel-operations/intents/${encodeURIComponent(intentId)}/dispatch`,{
    method:'POST', headers, body:JSON.stringify(candidate ? {source:scope} : {}),
  });
  const answer=await sent.json();
  if(!sent.ok)throw new Error(answer.error?.message??'Operation request failed');
  const response=panelHumanOperationDispatchResponseSchema.parse(answer);
  // What the owner reports changed reaches the page the way a conversation's change does: every shown object is read again.
  const outcome=response.kind==='dispatched'?response.outcome:null;
  const affected=outcome && 'affected' in outcome ? outcome.affected : undefined;
  if(affected){
    changed?.({target:null,affected});
    if(affected.objectTypes?.includes(APPLICATION)||affected.objects?.some(item=>item.objectType===APPLICATION)){
      window.dispatchEvent(new Event(HOME_PREFERENCES_CHANGED));
    }
  }
  return {decision:'confirm',response};
}

/** The platform's dialog naming what an operation acts on and what its owner said goes with it; true when confirmed. */
function askPerson(label:string,confirmation:Exclude<PanelHumanOperationConfirmation,{kind:'none'}>,appendTo?:HTMLElement){
  const {t,locale}=workbenchI18n().global;
  // The owner's names are text: each is rendered as a text node, never as markup.
  const names=({objects,total}:Pick<PanelOperationImpact,'objects'|'total'>)=>[
    h('ul',objects.map(object=>h('li',object.label))),
    h('p',t('platform.confirmOperationTotal',{total})),
  ];
  const impact=(value:PanelOperationImpact)=>[h('p',value.summary),...names(value)];
  // A staged file is named first, by its name and size, so the reader sees what the call hands its owner.
  const file=confirmation.kind==='impact'&&confirmation.upload
    ?[h('p',t('platform.confirmUploadFile',{name:confirmation.upload.name,size:panelUploadSize(confirmation.upload.size,locale.value)}))]:[];
  const message=h('div',confirmation.kind==='impact'?[...file,...impact(confirmation.impact)]
    :[...names(confirmation.targets),...(confirmation.skippedSummary?[h('p',confirmation.skippedSummary)]:[]),...(confirmation.impact?impact(confirmation.impact):[])]);
  return confirmDanger(message,label,{
    confirmButtonText:label,
    cancelButtonText:t('common.cancel'),
    ...(appendTo?.isConnected?{appendTo}:{}),
  });
}
function executionContext(source: object) {
  const context=executionBindings.get(source);
  if(!context) throw Object.assign(new Error("Frame execution context is not registered"),{code:"APP_HOST_FRAME_UNREGISTERED"});
  return context;
}

/**
 * Installs the port for the apps this shell shows in a same-origin iframe. It hands over values and calls of this page
 * load, never its Vue state: an app runs its own Vue and SDK version. The credential and the auth failure handling are
 * the ones the edition already gives its Manager pages, so a changed identity rebuilds the page and its app frames.
 */
/** The platform's router, as its app host was installed with it: where a panel's own navigation goes at full page. */
let hostRouter: Router | null = null;
let hostPreferences: { theme: { value: string } } | null = null;
/** The reader's light or dark mode, as the platform shows it: what a theme's values are taken in. */
export function hostThemeMode(): "light" | "dark" {
  return hostPreferences?.theme.value === "dark" ? "dark" : "light";
}
export function platformRouter(): Router {
  if (!hostRouter) throw new Error("The platform's router comes with its app host, which is not installed");
  return hostRouter;
}

export function installAppHost(options: {
  credential: AppHostCredential | null;
  preferences: PlatformPreferences;
  router: Router;
  onAuthFailure(status: 401 | 402): void;
}) {
  const { preferences } = options;
  hostRouter = options.router;
  hostPreferences = preferences;
  const current = (): AppHostPreferences => ({ locale: preferences.locale.value, theme: preferences.theme.value });
  (window as Window & { [APP_HOST_GLOBAL]?: AppHost })[APP_HOST_GLOBAL] = {
    snapshot() {
      const user = authHost().getUserInfo();
      return {
        ...current(),
        apiBase: readRuntimeConfig().apiBase,
        user: user && { userId: user.userId, loginCode: user.loginCode, userName: user.userName, domainId: user.domainId },
      };
    },
    executionContext,
    async request(source,path,{registerLiveReadCompletion,...init},service){
      const execution=executionContext(source);
      if(!path.startsWith('/')||path.startsWith('//')||/[#\\]/.test(path)||!['','/data-query'].includes(service))throw new Error('Invalid SDK request target');
      const decoded=decodeURIComponent(path.split('?')[0]);
      if(decoded.includes('\\')||decoded.split('/').some(segment=>segment==='.'||segment==='..'))throw new Error('Invalid SDK request target');
      const method=(init.method??'GET').toUpperCase();
      // A panel's frame asks only for what its own declaration covers; every other frame for the SDK's capabilities.
      const panel=panelFrames.get(source);
      if(panel&&service===''&&method==='POST'&&path===PANEL_READ)init={...init,body:readAsFrame(panel,init.body)};
      const frameLiveReads=panel&&service===''&&method==='POST'&&path===PANEL_LIVE_READ?liveReadsAsFrame(panel,init.body):undefined;
      if(panel){
        const operation = service === "" && frameOperationRequest(panel, method, path, init);
        if (operation) {
          path = operation.path;
          init = operation.init;
        } else {
          admitPanelRequest(panel,method,path,service,init.body);
        }
      }else{
        const allowed=service==='/data-query'?['/metricView/queryById','/metricView/execute','/action/form','/action/execute']:[];
        if(service==='/data-query'&&!allowed.includes(path))throw new Error('Use a declared SDK capability');
        const declared=['/business-definitions','/business-definition-triggers','/assistant'].some(prefix=>path===prefix||path.startsWith(prefix+'/')||path.startsWith(prefix+'?'));
        if(service===''&&!declared)throw new Error('Use a declared SDK product operation');
      }
      if(!['GET','POST','PUT','DELETE'].includes(method))throw new Error('Unsupported SDK request method');
      const headers=new Headers(init.headers);
      headers.delete(EXECUTION_CONTEXT_HEADER);headers.delete('tk');headers.delete('authorization');headers.delete('x-api-key');
      // A multipart body's Content-Type carries its boundary: only the browser that writes the body may state it.
      if(init.body instanceof FormData)headers.delete('content-type');
      if(!options.credential)throw new Error('Platform credential unavailable');
      if(options.credential.type==='token')headers.set('tk',options.credential.token);
      if(options.credential.type==='apiKey')headers.set('x-api-key',options.credential.apiKey);
      // A preview marks every request it sends; each write entry refuses that identity itself. Reads and
      // building travel exactly as they do live because their owners do not admit writes by this header.
      if(execution.kind==='preview')headers.set(EXECUTION_CONTEXT_HEADER,previewExecutionContextHeader);
      if(frameLiveReads){
        if(!registerLiveReadCompletion)throw new Error("The frame bridge must report live read consumption");
        return frameLiveReadResponse(frameLiveReads,execution.kind,init.signal??undefined,registerLiveReadCompletion);
      }
      const response=await fetchWorkbench(readRuntimeConfig().apiBase,`${service}${path}`,{...init,headers,credentials:'omit'});
      return panel?relayToPanel(panel,method,path,service,response):response;
    },
    invalidateProductData(source,event){
      if(executionContext(source).kind!=='live'||!publishedFrames.has(source))throw new Error('Published application identity is required');
      if(typeof event.actionId!=='string'||!Array.isArray(event.objectTypes)||event.objectTypes.some(value=>typeof value!=='string'))throw new Error('Invalid Action invalidation event');
      invalidateProductData(event);
    },
    subscribeExecutionContext(source, listener) {
      executionContext(source);
      const listeners=executionListeners.get(source) ?? new Set();executionListeners.set(source,listeners);listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    credential: () => options.credential,
    subscribePreferences: (listener) => watch(current, (value) => listener(value)),
    navigate(path) {
      if (!path.startsWith("/") || path.startsWith("//")) throw new Error(`Not a platform route: ${path}`);
      void options.router.push(path);
    },
    onAuthFailure: options.onAuthFailure,
    setPageContext() {},
    subscribeFrameInsets(source, listener) {
      executionContext(source);
      const listeners = insetListeners.get(source) ?? new Set();
      insetListeners.set(source, listeners);
      listeners.add(listener);
      listener(frameInsets.get(source) ?? NO_INSETS);
      return () => { listeners.delete(listener); };
    },
  };
}
