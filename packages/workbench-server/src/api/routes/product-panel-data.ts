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


  const continuousErrorResponse = (error: unknown): Exclude<ProductPanelReadResponse, { status: "ready" }> => (
    error instanceof Error && "status" in error && error.status === 403
      ? { status: "forbidden", reason: error.message }
      : { status: "error", message: error instanceof Error ? error.message : String(error) }
  );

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
      const send = (frame: unknown) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(productPanelLiveReadFrameSchema.parse(frame))}

`);
      };
      let stopped = false;
      const close = () => {
        if (stopped) return;
        stopped = true;
        for (const closeSource of closers.values()) closeSource();
        closers.clear();
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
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
          const sink = {
            append: (batch: readonly unknown[], position: string | number, gap?: boolean) => {
              positions[index] = position;
              send({ kind: "append", index, items: batch, position, ...(gap ? { gap } : {}) });
            },
            value: (response: ProductPanelReadResponse, position?: string | number) => {
              if (position !== undefined) positions[index] = position;
              send({ kind: "value", index, response, ...(position !== undefined ? { position } : {}) });
            },
            end: (response: ProductPanelReadResponse) => {
              const closeSource = closers.get(index);
              if (closeSource) closeSource();
              closers.delete(index);
              send({ kind: "status", index, response });
            },
          };
          try {
            closers.set(index, await registration.continuous.open(plan.readContext, positions[index], sink));
          } catch (error) {
            send({ kind: "status", index, response: continuousErrorResponse(error) });
          }
        }));
      };
      const heartbeat = setInterval(() => {
        void (async () => {
          if (stopped) return;
          const { prepared, admissions } = await admitted();
          await Promise.all(admissions.map(async (admission, index) => {
            if (!closers.has(index)) return;
            let refusal: Exclude<ProductPanelReadResponse, { status: "ready" }> | undefined;
            if (admission.status !== "ready") refusal = admission;
            if (!refusal) {
              const plan = prepared.plans[index];
              if (plan?.ok && plan.kind === "data") {
                try {
                  await admitContinuousOwner(plan);
                } catch (error) {
                  refusal = continuousErrorResponse(error);
                }
              }
            }
            if (!refusal) return;
            const closeSource = closers.get(index)!;
            closeSource();
            closers.delete(index);
            send({ kind: "status", index, response: refusal });
          }));
          send({ kind: "heartbeat", at: Date.now() });
        })().catch(error => {
          send({ kind: "heartbeat", at: Date.now() });
          console.error(error);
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
