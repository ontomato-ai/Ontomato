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
import type {PanelCandidateOperationSource} from '@ontomato/contracts/panel-host';
import {panelHumanOperationDispatchResponseSchema,panelHumanOperationPreparationSchema,type PanelHumanOperationConfirmation,type PanelUseRef,type PanelOperationConfirmationResult} from '@ontomato/contracts/panel-agent';
import type {PanelOperationImpact} from '@ontomato/contracts/panel-operations';
import {panelUploadSize} from '@ontomato/contracts/panel-upload';
import {servePageComposerKey,type PageComposerExpand,type PageComposerRequest,type ServePageComposer} from '@ontomato/agent-shell-ui';

const executionBindings = new WeakMap<object, AppExecutionContext>();
const publishedFrames=new WeakMap<object,string>();
const executionListeners = new WeakMap<object, Set<(context: AppExecutionContext) => void>>();
const frameInsets = new WeakMap<object, AppFrameInsets>();
const insetListeners = new WeakMap<object, Set<(insets: AppFrameInsets) => void>>();
const NO_INSETS: AppFrameInsets = { bottom: 0 };
let bridge:ReturnType<typeof installAppBridge>|undefined;
/**
 * Mounted after the shell installs its context, router and identity providers. The composers the shell draws register
 * here (`servePageComposerKey`), so a panel run in the platform document reaches the one on screen.
 */
export function installProductEmbedding(app:App){
  app.provide(servePageComposerKey,servePageComposer);
  const host=(window as Window & {[APP_HOST_GLOBAL]?:AppHost})[APP_HOST_GLOBAL];
  if(!host)return;
  // The bridge answers a frame as the application it was registered under: a published application's, or a panel
  // application's.
  bridge?.dispose();bridge=installAppBridge(app,host,source=>publishedFrames.get(source),()=>true);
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
 * Expands the page's composer, the one shown last, with a conversation entry a panel's member declares: a frame's once
 * this host has checked it against the record it read, a directly drawn panel's as the platform read it.
 */
export function expandDeclaredComposer(entry:PageComposerRequest){
  const expand=composers.at(-1);
  if(!expand)throw new Error('This page has no composer');
  return expand(entry);
}
/** Both mounts use Node's frozen confirmation and dispatch under the same placement. */
export async function confirmPanelIntent(
  scope:PanelUseRef | PanelCandidateOperationSource,intentId:string,changed?: (change:PanelObjectChange)=>void,admit?:(operationId:string)=>void,
  options?:{onConfirmed?:()=>void;skipDialog?:boolean;appendTo?:HTMLElement;beforeDispatch?:()=>Promise<void>|void},
):Promise<PanelOperationConfirmationResult>{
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
  // Staged files are named first, by name and size, so the reader sees what the call hands its owner.
  const files=confirmation.kind==='impact'&&confirmation.uploads?.length
    ?confirmation.uploads.map(upload=>h('p',t('platform.confirmUploadFile',{name:upload.name,size:panelUploadSize(upload.size,locale.value)}))):[];
  const message=h('div',confirmation.kind==='impact'?[...files,...impact(confirmation.impact)]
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
    async request(source,path,init,service){
      const execution=executionContext(source);
      if(!path.startsWith('/')||path.startsWith('//')||/[#\\]/.test(path)||!['','/data-query'].includes(service))throw new Error('Invalid SDK request target');
      const decoded=decodeURIComponent(path.split('?')[0]);
      if(decoded.includes('\\')||decoded.split('/').some(segment=>segment==='.'||segment==='..'))throw new Error('Invalid SDK request target');
      const method=(init.method??'GET').toUpperCase();
      const allowed=service==='/data-query'?['/metricView/queryById','/metricView/execute','/action/form','/action/execute']:[];
      if(service==='/data-query'&&!allowed.includes(path))throw new Error('Use a declared SDK capability');
      const declared=['/business-definitions','/business-definition-triggers','/assistant'].some(prefix=>path===prefix||path.startsWith(prefix+'/')||path.startsWith(prefix+'?'));
      if(service===''&&!declared)throw new Error('Use a declared SDK product operation');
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
      return fetchWorkbench(readRuntimeConfig().apiBase,`${service}${path}`,{...init,headers,credentials:'omit'});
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
