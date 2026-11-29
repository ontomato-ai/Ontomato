import {
  PANEL_LIVE_READS_PATH, PANEL_READ_BATCH_PATH, productPanelLiveReadsRequestSchema, productPanelReadBatchRequestSchema, productPanelReadRequestSchema, productPanelLiveReadFrameSchema,
  type ProductPanelReadRequest, type ProductPanelReadResponse,
} from "@ontomato/contracts/panel-host";
import { AGENT_EXECUTION_HEADER } from "@ontomato/contracts/agent-runtime-business-callbacks";
import { Router, type RequestHandler } from "express";
import type { ZodType } from "zod";
import { resolveLocale } from "../../i18n";
import { runWithLogContext } from "../../logging/log-context";
import { admitPreparedDataReads, continuousRegistrationFor, prepareRegisteredDataReads, runPreparedDataReads, type RegisteredDataRead } from "../../services/product-panels/registered-read-plan";
import { initializeSse } from "../../utils/sse";
import { context, wrap } from "../utils/agent-host";
import { getApiKeyFromRequest, getLocaleFromRequest, getTokenFromRequest } from "../utils/request";

function isRegisteredRead(read: ProductPanelReadRequest): read is RegisteredDataRead {
  return read.source.kind === "registered" || read.source.kind === "frame";
}

export function createProductPanelReadRouter(authenticate: RequestHandler) {
  const router = Router();
  const scopedAccess = Router().use(authenticate);

  function handle<T>(schema: ZodType<T>, items: (body: T) => ProductPanelReadRequest[], batch: boolean): RequestHandler {
    return (req, res, next) => {
      const parsed = schema.safeParse(req.body);
      // Preview and execution proxy requests keep their owner-specific context.
      const scopedRequest = Boolean(req.header("X-Ontomato-Retrieval-Caller-Id"))
        || req.header(AGENT_EXECUTION_HEADER) !== undefined;
      const all = parsed.success ? items(parsed.data) : [];
      const scoped = scopedRequest || all.some(read => !isRegisteredRead(read));
      const formal: RegisteredDataRead[] = scoped ? [] : all as RegisteredDataRead[];

      async function readFormal(): Promise<ProductPanelReadResponse[]> {
        if (!formal.length) return [];
        const credentials = {
          token: getTokenFromRequest(req),
          apiKey: getApiKeyFromRequest(req),
          locale: resolveLocale(getLocaleFromRequest(req)),
        };
        const prepared = await prepareRegisteredDataReads(credentials, formal, { location: req });
        return runPreparedDataReads(credentials, prepared);
      }

      async function readScoped(): Promise<ProductPanelReadResponse[]> {
        const { owner, credentials } = context(req);
        return runWithLogContext({ ...owner, token: credentials.token, apiKey: credentials.apiKey }, async () => {
          const prepared = await prepareRegisteredDataReads(credentials, all, { owner, location: req });
          return runPreparedDataReads(credentials, prepared);
        });
      }

      const respond = wrap(async () => {
        if (!parsed.success) throw parsed.error;
        const results = formal.length ? await readFormal() : await readScoped();
        res.json(batch ? { results } : results[0]);
      });
      if (parsed.success && !scoped) return respond(req, res, next);
      scopedAccess(req, res, error => error ? next(error) : respond(req, res, next));
    };
  }


  const continuousErrorResponse = (error: unknown): Exclude<ProductPanelReadResponse, { status: "ready" }> => {
    if (error instanceof Error && "status" in error && error.status === 403) return { status: "forbidden", reason: error.message };
    const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
    return { status: "error", message: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) };
  };

  async function admitContinuousOwner(plan: Extract<Awaited<ReturnType<typeof prepareRegisteredDataReads>>["plans"][number], { ok: true; kind: "data" }>) {
    const registration = continuousRegistrationFor(plan);
    if (registration?.continuous?.admit) await registration.continuous.admit(plan.readContext);
    return registration;
  }

  router.post(PANEL_LIVE_READS_PATH, (req, res, next) => {
    const parsed = productPanelLiveReadsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      next(parsed.error);
      return;
    }
    const scopedRequest = Boolean(req.header("X-Ontomato-Retrieval-Caller-Id")) || req.header(AGENT_EXECUTION_HEADER) !== undefined;
    const start = async () => {
      const credentials = scopedRequest
        ? context(req).credentials
        : { token: getTokenFromRequest(req), apiKey: getApiKeyFromRequest(req), locale: resolveLocale(getLocaleFromRequest(req)) };
      const owner = scopedRequest ? context(req).owner : undefined;
      const items = parsed.data.reads;
      const admitted = async () => {
        const prepared = await prepareRegisteredDataReads(credentials, items, { ...(owner ? { owner } : {}), location: req });
        return { prepared, admissions: await admitPreparedDataReads(credentials, prepared) };
      };
      initializeSse(res);
      const closers = new Map<number, () => void>();
      const positions = items.map(item => item.position);
      const versions = items.map(() => 0);
      type PendingFrame =
        | { kind: "append"; items: readonly unknown[]; position: string | number; gap?: boolean }
        | { kind: "value"; response: ProductPanelReadResponse; position?: string | number }
        | { kind: "end"; response: ProductPanelReadResponse };
      const pending = new Map<number, PendingFrame[]>();
      const send = (frame: unknown) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(productPanelLiveReadFrameSchema.parse(frame))}

`);
      };
      let stopped = false;
      const close = () => {
        if (stopped) return;
        stopped = true;
        for (const index of closers.keys()) versions[index]! += 1;
        for (const closeSource of closers.values()) closeSource();
        closers.clear();
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
      };
      const deliverEnd = (index: number, response: ProductPanelReadResponse) => {
        versions[index]! += 1;
        const closeSource = closers.get(index);
        if (closeSource) closeSource();
        closers.delete(index);
        send({ kind: "status", index, response });
      };
      const open = async () => {
        const { prepared, admissions } = await admitted();
        await Promise.all(admissions.map(async (admission, index) => {
          if (admission.status !== "ready") {
            send({ kind: "status", index, response: admission });
            return;
          }
          if (closers.has(index) || stopped) return;
          const plan = prepared.plans[index];
          if (!plan?.ok || plan.kind !== "data") {
            send({ kind: "status", index, response: { status: "error", message: "Continuous read is unavailable", code: "PANEL_LIVE_READ_UNAVAILABLE" } });
            return;
          }
          let registration: ReturnType<typeof continuousRegistrationFor>;
          try {
            registration = await admitContinuousOwner(plan);
          } catch (error) {
            send({ kind: "status", index, response: continuousErrorResponse(error) });
            return;
          }
          if (!registration?.continuous) {
            send({ kind: "status", index, response: { status: "error", message: "Read does not support continuous delivery", code: "PANEL_LIVE_READ_UNSUPPORTED" } });
            return;
          }
          const version = versions[index]!;
          const sink = {
            append: (batch: readonly unknown[], position: string | number, gap?: boolean) => {
              if (version !== versions[index]) return;
              const held = pending.get(index);
              if (held) {
                held.push({ kind: "append", items: batch, position, ...(gap ? { gap } : {}) });
                return;
              }
              positions[index] = position;
              send({ kind: "append", index, items: batch, position, ...(gap ? { gap } : {}) });
            },
            value: (response: ProductPanelReadResponse, position?: string | number) => {
              if (version !== versions[index]) return;
              const held = pending.get(index);
              if (held) {
                held.push({ kind: "value", response, ...(position !== undefined ? { position } : {}) });
                return;
              }
              if (position !== undefined) positions[index] = position;
              send({ kind: "value", index, response, ...(position !== undefined ? { position } : {}) });
            },
            end: (response: ProductPanelReadResponse) => {
              if (version !== versions[index]) return;
              const held = pending.get(index);
              if (held) {
                held.push({ kind: "end", response });
                return;
              }
              deliverEnd(index, response);
            },
          };
          try {
            closers.set(index, await registration.continuous.open(plan.readContext, positions[index], sink));
          } catch (error) {
            send({ kind: "status", index, response: continuousErrorResponse(error) });
          }
        }));
      };
      let rechecking = false;
      const heartbeat = setInterval(() => {
        if (rechecking) return;
        rechecking = true;
        void (async () => {
          if (stopped) return;
          const checked = [...closers.keys()];
          for (const index of checked) pending.set(index, []);
          let prepared: Awaited<ReturnType<typeof admitted>>["prepared"];
          let admissions: Awaited<ReturnType<typeof admitted>>["admissions"];
          try {
            ({ prepared, admissions } = await admitted());
          } catch (error) {
            const response = continuousErrorResponse(error);
            for (const index of checked) {
              pending.delete(index);
              versions[index]! += 1;
              const closeSource = closers.get(index);
              if (closeSource) closeSource();
              closers.delete(index);
              send({ kind: "status", index, response });
            }
            return;
          }
          let renewed = false;
          await Promise.all(admissions.map(async (admission, index) => {
            const held = pending.get(index);
            if (!held) return;
            let refusal: Exclude<ProductPanelReadResponse, { status: "ready" }> | undefined;
            if (admission.status !== "ready") refusal = admission;
            const plan = prepared.plans[index];
            if (!refusal && (!plan?.ok || plan.kind !== "data")) {
              refusal = { status: "error", message: "Continuous read is unavailable", code: "PANEL_LIVE_READ_UNAVAILABLE" };
            }
            if (!refusal && plan?.ok && plan.kind === "data") {
              try {
                await admitContinuousOwner(plan);
              } catch (error) {
                refusal = continuousErrorResponse(error);
              }
            }
            pending.delete(index);
            if (refusal) {
              held.length = 0;
              versions[index]! += 1;
              const closeSource = closers.get(index);
              if (closeSource) closeSource();
              closers.delete(index);
              send({ kind: "status", index, response: refusal });
              return;
            }
            for (const frame of held) {
              if (frame.kind === "append") {
                positions[index] = frame.position;
                send({ kind: "append", index, items: frame.items, position: frame.position, ...(frame.gap ? { gap: frame.gap } : {}) });
              } else if (frame.kind === "value") {
                if (frame.position !== undefined) positions[index] = frame.position;
                send({ kind: "value", index, response: frame.response, ...(frame.position !== undefined ? { position: frame.position } : {}) });
              } else {
                deliverEnd(index, frame.response);
              }
            }
            if (closers.has(index)) renewed = true;
          }));
          if (renewed) send({ kind: "heartbeat", at: Date.now() });
        })().catch(error => {
          console.error(error);
        }).finally(() => {
          rechecking = false;
        });
      }, 15000);
      heartbeat.unref();
      req.on("close", close);
      await open();
    };
    const run = () => start().catch(next);
    if (scopedRequest) scopedAccess(req, res, error => error ? next(error) : run());
    else run();
  });

  router.post("/product-panels/read", handle(productPanelReadRequestSchema, read => [read], false));
  router.post(PANEL_READ_BATCH_PATH, handle(productPanelReadBatchRequestSchema, ({ reads }) => reads, true));
  return router;
}
