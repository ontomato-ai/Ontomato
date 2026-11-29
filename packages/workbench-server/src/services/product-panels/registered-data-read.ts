import { runtimeJsonObjectSchema } from "@ontomato/contracts/agent-runtime-values";
import type { ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import type { PanelReadResultShape } from "@ontomato/contracts/panel-read-results";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import { panelReadParameterSchemas } from "@ontomato/contracts/panel-projection";
import type { AssistantCredentials } from "../../utils/assistant-credentials";
import type { ProductOwner } from "../product-governance/service-authentication";
import { HttpError } from "../../utils/errors";
import { readViaJava, successfulJavaAppendResult } from "./java-panel-reads";
import type {
  JavaBatchRead, JavaPanelRead, JavaPanelReadAction, JavaPanelReadResult, JavaPanelViewer, JavaRegisteredPanelEntry,
  PanelReadRanges, PanelReadVisibility, PreparedOwnerReadFacts,
} from "./java-panel-reads";
import type { PanelReadBatchCache } from "./member-path";
import { unwrapReadDirective, withReadDirective } from "./read-directive";

export type PanelReadSelection = { kind: "platform" | "customer"; typeId: string; method: string; primaryKey?: string };

export function formParams(params: Record<string, unknown>) {
  const values = panelReadParameterSchemas.panelFormValues.optional().parse(params.values);
  return {
    values,
    changedField: panelReadParameterSchemas.changedField.optional().parse(params.changedField) ?? null,
  };
}

export interface RegisteredDataReadContext {
  owner: ProductOwner;
  /** Application facts from the located entrance or the authorized application preview. */
  entryApplication?: Pick<JavaRegisteredPanelEntry, "applicationId" | "includePlatformAgentsInChat">;
  credentials: AssistantCredentials;
  selection: PanelReadSelection;
  params: Record<string, unknown>;
  inputs: Readonly<Record<string, unknown>>;
  projection: ProductProjection;
  cache: Pick<PanelReadBatchCache, "read">;
  /** The viewer identity returned by the Java read batch, when presentment happens after that batch. */
  javaViewer?: JavaPanelViewer;
  location?: { protocol: string; headers: Record<string, unknown> };
  /** The operations, among those the registration carries, whose facts this page's rows need from this read. */
  rowOperations: readonly string[];
}

export interface RegisteredOwnerReadPlan {
  call?: RegisteredJavaCall;
  visibility?: readonly PanelReadVisibility[];
  present(payload: unknown, ranges: PanelReadRanges | undefined): unknown | Promise<unknown>;
}

export interface RegisteredLocalDataRead {
  visibility?: readonly PanelReadVisibility[];
  /** A mixed owner also needs its Java facts in the same batch item. */
  readJavaFacts?: true;
  read(owner: ProductOwner, ranges: PanelReadRanges | undefined, javaFacts: unknown,
    credentials: AssistantCredentials, primaryKey: string | undefined, params: Record<string, unknown>): unknown | Promise<unknown>;
}

export type RegisteredJavaCall = Omit<NonNullable<JavaPanelRead["call"]>, "parameters"> & { parameters: Record<string, unknown> };

export interface RegisteredDataReadItem {
  call?: RegisteredJavaCall;
  visibleKinds?: readonly PanelReadVisibility[];
}

export function javaReadItem(item: RegisteredDataReadItem): Pick<JavaPanelRead, "call" | "visibleKinds"> {
  return {
    ...(item.visibleKinds && { visibleKinds: item.visibleKinds }),
    ...(item.call && { call: { ...item.call, parameters: runtimeJsonObjectSchema.parse(item.call.parameters) } }),
  };
}

/** An operation's facts for one row's target, as the list read carried them back. */
export type CarriedRowFacts = (operation: string, target: { objectType: string; primaryKey: string }) => unknown;

/** The only read shape a registration contributes to the platform. */
export interface RegisteredDataReadPlan {
  reads: readonly RegisteredDataReadItem[];
  present(results: readonly JavaPanelReadResult[], context: RegisteredDataReadContext): unknown | Promise<unknown>;
  /** The facts of `context.rowOperations` this read carried back, by each row's target. */
  rowFacts?(results: readonly JavaPanelReadResult[]): CarriedRowFacts;
}

export interface RegisteredContinuousReadSink {
  append(items: readonly unknown[], position: string | number, gap?: boolean): void;
  value(response: ProductPanelReadResponse, position?: string | number): void;
  end(response: ProductPanelReadResponse): void;
}

export function continuousErrorResponse(error: unknown): Exclude<ProductPanelReadResponse, { status: "ready" }> {
  if (error instanceof Error && "status" in error && error.status === 403) return { status: "forbidden", reason: error.message };
  const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
  return { status: "error", message: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) };
}

/** Owner implementation of a continuous read. The returned function releases only this observation's source. */
export type RegisteredContinuousReadOpen = (
  context: RegisteredDataReadContext,
  position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) => (() => void) | Promise<(() => void)>;

export interface RegisteredDataReadRegistration {
  /** Platform reads are exact type and method pairs; customer object reads use kind without a fixed type id. */
  typeId?: string;
  method?: string;
  kind?: "customer";
  /**
   * Operations whose availability facts this list can carry back for its rows: the same facts the operation's own read
   * gives, so the operation's rule decides. The platform asks only for the ones a page needs, in `rowOperations`.
   */
  carries?: readonly string[];
  /** Continuous delivery implementation declared by this owner, when the read supports one. */
  continuous?: {
    delivery: "value" | "append";
    /** Owner admission re-checked on the fixed heartbeat, independent of stream volume. */
    admit?: (context: RegisteredDataReadContext) => void | Promise<void>;
    open: RegisteredContinuousReadOpen;
  };
  plan(context: RegisteredDataReadContext): RegisteredDataReadPlan | Promise<RegisteredDataReadPlan>;
}

export type RegisteredContinuousRead = NonNullable<RegisteredDataReadRegistration["continuous"]>;

function invalidAppendResponse(): never {
  throw new HttpError(502, "Invalid response from the panel read owner", "PANEL_READ_OWNER_RESPONSE_INVALID");
}

export function javaAppendItem(read: JavaBatchRead, action: JavaPanelReadAction, position?: string | number): JavaBatchRead {
  if (!read.call) throw new HttpError(422, "Read does not support continuous delivery", "PANEL_LIVE_READ_UNSUPPORTED");
  const call = { ...read.call };
  delete call.rowOperations;
  return {
    ...read,
    call: {
      ...call,
      action,
      ...(position !== undefined ? { position } : {}),
    },
  };
}

function appendAnswer(result: JavaPanelReadResult) {
  readyPayload(result);
  if (!successfulJavaAppendResult(result)) invalidAppendResponse();
  const { items, next, position, gap, readAfterMs } = result;
  return { items, next, position, gap, readAfterMs };
}

function openJavaAppendRead(
  read: JavaBatchRead, resultShape: PanelReadResultShape,
  context: RegisteredDataReadContext, position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) {
  const controller = new AbortController();
  let scanPosition = position;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const release = () => {
    if (closed) return;
    closed = true;
    controller.abort();
    if (timer) clearTimeout(timer);
    timer = undefined;
    wake?.();
  };
  const pause = (ms: number) => new Promise<void>(resolve => {
    wake = resolve;
    timer = setTimeout(() => {
      timer = undefined;
      wake = undefined;
      resolve();
    }, ms);
    timer.unref?.();
  });
  const run = async () => {
    try {
      for (;;) {
        if (closed) return;
        let appendItems: unknown[] | undefined;
        let appendItemsValidated = false;
        const validateAppendItems = (items: readonly unknown[]) => {
          appendItems = undefined;
          appendItemsValidated = true;
          const parsedItems: unknown[] = [];
          for (const item of items) {
            const parsed = resultShape.schema.safeParse(item);
            if (!parsed.success) return false;
            parsedItems.push(parsed.data);
          }
          appendItems = parsedItems;
          return true;
        };
        const batch = await readViaJava(context.owner, [javaAppendItem(read, "append", scanPosition)], context.credentials,
          { signal: controller.signal, validAppendItems: validateAppendItems });
        if (closed) return;
        const answer = appendAnswer(batch.results[0]!);
        scanPosition = answer.next;
        if (answer.items.length) {
          if (!appendItemsValidated) validateAppendItems(answer.items);
          if (!appendItems) invalidAppendResponse();
          sink.append(appendItems, answer.position!, answer.gap);
        }
        const wait = answer.readAfterMs;
        if (wait > 0) await pause(wait);
      }
    } catch (error) {
      if (!closed) sink.end(continuousErrorResponse(error));
    }
  };
  void run();
  return release;
}

/** Continuous delivery of a Java owner's same-name append registration, with no read-specific Node implementation. */
export function javaAppendContinuousRead(read: JavaBatchRead, resultShape: PanelReadResultShape): RegisteredContinuousRead {
  return {
    delivery: "append",
    open: (context, position, sink) => openJavaAppendRead(read, resultShape, context, position, sink),
  };
}

/**
 * A present function uses this already-shaped failure to choose the exact browser response for a non-ready read item.
 * Outside a panel read response it is the matching HTTP refusal.
 */
export class RegisteredDataReadFailure extends HttpError {
  constructor(readonly response: ProductPanelReadResponse) {
    super(
      response.status === "forbidden" ? 403 : response.status === "empty" ? 404 : 422,
      response.status === "forbidden" ? response.reason ?? response.status : response.status === "error" ? response.message : response.status,
      response.status === "error" ? response.code : undefined,
    );
  }
}

function resultError(message: string, code: string | null | undefined, messageOnlyCodes?: readonly string[]): ProductPanelReadResponse {
  const messageOnly = code && messageOnlyCodes?.includes(code);
  return { status: "error", message, ...(code && !messageOnly && { code }) };
}

export type ContextualReadyPayloadOptions = ReadyPayloadOptions | ((context: RegisteredDataReadContext) => ReadyPayloadOptions);

export interface ReadyPayloadOptions {
  messageOnlyCodes?: readonly string[];
  errorMessage?(result: Extract<JavaPanelReadResult, { status: "error" }>): string | undefined;
}

function contextualReadyOptions(options: ContextualReadyPayloadOptions | undefined, context: RegisteredDataReadContext): ReadyPayloadOptions | undefined {
  return typeof options === "function" ? options(context) : options;
}

export function readyPayload(
  result: JavaPanelReadResult,
  options: ReadyPayloadOptions = {},
): Extract<JavaPanelReadResult, { status: "ready" }> {
  if (result.status === "ready") return result;
  if (result.status === "empty") throw new RegisteredDataReadFailure({ status: "empty" });
  if (result.status === "forbidden") throw new RegisteredDataReadFailure({ status: "forbidden", reason: result.error });
  const message = options.errorMessage?.(result) ?? result.error;
  throw new RegisteredDataReadFailure(resultError(message, result.code, options.messageOnlyCodes));
}

function rethrowMessageOnlyHttpError(error: unknown, options: ContextualReadyPayloadOptions | undefined, context: RegisteredDataReadContext): never {
  const messageOnlyCodes = contextualReadyOptions(options, context)?.messageOnlyCodes;
  if (error instanceof HttpError && error.code && messageOnlyCodes?.includes(error.code))
    throw new RegisteredDataReadFailure({ status: "error", message: error.message });
  throw error;
}

export function defaultRegisteredJavaCall({ selection, params }: RegisteredDataReadContext): RegisteredJavaCall {
  return {
    type: selection.typeId,
    name: selection.method,
    parameters: {
      ...params,
      ...(selection.primaryKey !== undefined && { primaryKey: selection.primaryKey }),
    },
  };
}

/** Adapt an owner read implementation to the single registered plan shape. */
export function ownerReadPlan(ownerRead: RegisteredOwnerReadPlan, readyOptions?: ContextualReadyPayloadOptions): RegisteredDataReadPlan {
  return {
    reads: [{
      ...(ownerRead.call && { call: ownerRead.call }),
      ...(ownerRead.visibility && { visibleKinds: ownerRead.visibility }),
    }],
    async present(results, context) {
      const { payload, visibility, rereadAfterMs, sourceObjectTypes } =
        readyPayload(results[0], contextualReadyOptions(readyOptions, context));
      const value = await ownerRead.present(payload, visibility);
      if (rereadAfterMs === undefined && sourceObjectTypes === undefined) return value;
      return withReadDirective(value, {
        ...(rereadAfterMs !== undefined && { rereadAfterMs }),
        ...(sourceObjectTypes !== undefined && { sourceObjectTypes }),
      });
    },
  };
}

/** Adapt a multi-fact owner implementation to the single registered plan shape. */
export function ownerFactsPlan(facts: PreparedOwnerReadFacts, readyOptions?: ContextualReadyPayloadOptions): RegisteredDataReadPlan {
  return {
    reads: [{}, ...facts.facts],
    async present(results, context) {
      readyPayload(results[0], contextualReadyOptions(readyOptions, context));
      try {
        return await facts.present(context.javaViewer ?? context.owner, results.slice(1));
      } catch (error) {
        rethrowMessageOnlyHttpError(error, readyOptions, context);
      }
    },
  };
}

/** Adapt a Node-local read implementation to the single registered plan shape. */
export function localReadPlan(
  context: RegisteredDataReadContext,
  local: RegisteredLocalDataRead,
  call?: RegisteredJavaCall,
  readyOptions?: ContextualReadyPayloadOptions,
): RegisteredDataReadPlan {
  const javaCall = call ?? (local.readJavaFacts ? defaultRegisteredJavaCall(context) : undefined);
  return {
    reads: [{
      ...(javaCall && { call: javaCall }),
      ...(local.visibility && { visibleKinds: local.visibility }),
    }],
    present: async results => {
      const { payload, visibility } = readyPayload(results[0], contextualReadyOptions(readyOptions, context));
      return local.read(context.owner, visibility, payload, context.credentials, context.selection.primaryKey, context.params);
    },
  };
}

export function ownerReadRegistration(
  typeId: string, method: string,
  prepare: (context: RegisteredDataReadContext) => RegisteredOwnerReadPlan | undefined | Promise<RegisteredOwnerReadPlan | undefined>,
  readyOptions?: ContextualReadyPayloadOptions,
): RegisteredDataReadRegistration {
  return { typeId, method, plan: async context => ownerReadPlan((await prepare(context))!, readyOptions) };
}

export function ownerFactsRegistration(
  typeId: string, method: string,
  facts: (context: RegisteredDataReadContext) => PreparedOwnerReadFacts | undefined | Promise<PreparedOwnerReadFacts | undefined>,
  readyOptions?: ContextualReadyPayloadOptions,
): RegisteredDataReadRegistration {
  return { typeId, method, plan: async context => ownerFactsPlan((await facts(context))!, readyOptions) };
}

export function localReadRegistration(
  typeId: string, method: string,
  local: RegisteredLocalDataRead,
  call?: (context: RegisteredDataReadContext) => RegisteredJavaCall | Promise<RegisteredJavaCall>,
  readyOptions?: ContextualReadyPayloadOptions,
): RegisteredDataReadRegistration {
  return { typeId, method, plan: async context => localReadPlan(context, local, call && await call(context), readyOptions) };
}

export function managedRegisteredOpsRead<Adapter>(
  adapter: (owner: ProductOwner, locale: string | undefined, facts: unknown) => Adapter,
  read: (adapter: Adapter, primaryKey: string, params: Record<string, unknown>) => Promise<unknown>,
): RegisteredLocalDataRead {
  return {
    readJavaFacts: true,
    read: (owner, _ranges, facts, credentials, primaryKey, params) =>
      read(adapter(owner, credentials.locale, facts), primaryKey!, params),
  };
}

export function registeredDataReadKey(typeId: string, method: string) {
  return `${typeId}.${method}`;
}

/** Render the value inside a read directive envelope and carry that envelope's directives through presentment. */
export async function renderReadPayload(payload: unknown, render: (value: unknown) => unknown | Promise<unknown>) {
  const { value, directive } = unwrapReadDirective(payload);
  const rendered = await render(value);
  return directive ? withReadDirective(rendered, directive) : rendered;
}

export function defaultReadRegistration(
  typeId: string, method: string, readyOptions?: ContextualReadyPayloadOptions,
  validate?: (context: RegisteredDataReadContext) => void,
): RegisteredDataReadRegistration {
  return {
    typeId, method,
    plan: context => {
      validate?.(context);
      return defaultOwnerReadPlan(context, readyOptions);
    },
  };
}

export function defaultOwnerReadPlan(context: RegisteredDataReadContext, readyOptions?: ContextualReadyPayloadOptions) {
  return ownerReadPlan({ call: defaultRegisteredJavaCall(context), present: payload => payload }, readyOptions);
}

export function presentedRegisteredDataRead(
  typeId: string, method: string,
  factory: (locale?: string) => object,
  validate?: (context: RegisteredDataReadContext) => void,
  readyOptions?: ContextualReadyPayloadOptions,
  call?: (context: RegisteredDataReadContext) => RegisteredJavaCall,
): RegisteredDataReadRegistration {
  return {
    typeId, method,
    plan(context) {
      validate?.(context);
      return ownerReadPlan({
        call: (call ?? defaultRegisteredJavaCall)(context),
        present(payload) {
          const presenters = factory(context.credentials.locale) as Partial<Record<string, (value: unknown, params: Record<string, unknown>) => unknown>>;
          const render = presenters[method]!;
          return renderReadPayload(payload, value => render(value, { ...context.params, primaryKey: context.selection.primaryKey! }));
        },
      }, readyOptions);
    },
  };
}
