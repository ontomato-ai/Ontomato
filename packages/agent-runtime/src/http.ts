import { agentUserQuestionRequestSchema } from "@ontomato/contracts/agent-user-questions";
import { presentationBindingSchema } from "@ontomato/contracts/agent-presentation";
import { Readable } from "node:stream";
import { agentInputSchema, agentRunContextSchema, agentRefSchema, agentActorRefSchema,agentChannelCommandSchema,agentAuthoritySchema,agentCredentialSchema } from "@ontomato/contracts/agent-channel";
import { workspaceRouter, workspaceOwner } from "./workspace-http";
import { runtimeCreateSessionRequestSchema } from "@ontomato/contracts/agent-runtime";
import { sessionHistoryQuerySchema } from "@ontomato/contracts/session-history";
import { runtimeHistoryQuerySchema } from "@ontomato/contracts/agent-runtime-history";
import { correlationId, withServiceLogContext, updateServiceLogContext, getServiceLogContext, LogQueryError } from "@ontomato/service-logging";
import { serviceLogIdentitySchema } from "@ontomato/contracts/service-logging";
import { runtimeLogger, runtimeDiagnostic } from "./logging";
import { timingSafeEqual } from "node:crypto";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { z } from "zod";
import {
  runtimeAdmissionHeadersSchema,
  runtimeServiceHeadersSchema,
  runtimeRequestHeadersSchema,
  runtimeEventSubscriptionSchema,
  runtimeSessionStatusesRequestSchema,
  runtimeRunMessagesRequestSchema,
  runtimeRunStatusQuerySchema,
} from "@ontomato/contracts/agent-runtime";
import { runtimeIdSchema } from "@ontomato/contracts/agent-runtime-values";
import type {
  RuntimeSessionRunFrame,
  RuntimeStreamFrame,
} from "@ontomato/contracts/agent-runtime-events";
import { AgentRuntime } from "./runtime";
import { RuntimeError } from "./errors";
import { chatModelSelectionCheckRequestSchema, reasoningSelectionSchema } from "@ontomato/contracts/model-settings";
import { runtimeEmbeddingsRequestSchema } from "@ontomato/contracts/runtime-embeddings";
import { litellmEntry } from "./model";
import { SESSION_FILE_MAX_BYTES } from "@ontomato/contracts/session-file";

const maxSessionFileBase64Length = Math.ceil(SESSION_FILE_MAX_BYTES / 3) * 4;
const sessionFileUploadSchema = z.object({ bytes: z.string() }).strict();

function readEventSubscription(query: Request["query"]) {
  const { afterSeq } = query;
  return runtimeEventSubscriptionSchema.parse({
    ...query,
    afterSeq: typeof afterSeq === "string" && afterSeq.trim() !== "" ? Number(afterSeq) : afterSeq,
  });
}

export function createRuntimeHttp(runtime: AgentRuntime) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const context = { correlationId: correlationId(req.header("X-Correlation-Id")) };
    res.setHeader("X-Correlation-Id", context.correlationId);
    withServiceLogContext(context, () => {
      const attribution = getServiceLogContext(), started = performance.now();
      res.once("close", () => {
        if (req.path === "/health" || req.path === "/v1/logs") return;
        withServiceLogContext(attribution, () => runtimeLogger.info("request completed", {
          kind: "http", method: req.method, path: req.path, status: res.headersSent ? res.statusCode : null,
          durationMs: Math.floor(performance.now() - started), outcome: !res.writableFinished ? "cancelled" : res.statusCode >= 400 ? "failure" : "success",
        }));
      });
      next();
    });
  });
  const identity = (req: Request) => {
    if (
      typeof req.headers.authorization !== "string" ||
      !/^Bearer \S+$/.test(req.headers.authorization)
    )
      throw new RuntimeError(
        401,
        "UNAUTHENTICATED",
        "Host service credential is required",
      );
    const headers = runtimeServiceHeadersSchema.parse(req.headers);
    const supplied = Buffer.from(headers.authorization.slice(7));
    const host = runtime.options.hosts.find((h) => {
      const expected = Buffer.from(h.token);
      return (
        expected.length === supplied.length &&
        timingSafeEqual(expected, supplied)
      );
    });
    if (!host)
      throw new RuntimeError(
        401,
        "UNAUTHENTICATED",
        "Invalid host service credential",
      );
    const user = serviceLogIdentitySchema.safeParse(req.header("X-Ontomato-User-Id"));
    updateServiceLogContext({ correlationId: headers["x-correlation-id"], userId: user.success ? user.data : null });
    for (const [field, header] of [["runId", "X-Ontomato-Run-Id"], ["sessionId", "X-Ontomato-Session-Id"]] as const) {
      const parsed = serviceLogIdentitySchema.safeParse(req.header(header));
      updateServiceLogContext({ [field]: parsed.success ? parsed.data : null });
    }
    return { host, correlationId: headers["x-correlation-id"] };
  };
  const scope = (req: Request) => {
    const { host, correlationId } = identity(req);
    const headers = runtimeRequestHeadersSchema.parse(req.headers);
    updateServiceLogContext({ domainId: headers["x-domain-id"] });
    return {
      host,
      correlationId,
      scope: { hostId: host.id, domainId: headers["x-domain-id"] },
    };
  };
  const route =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction) => {
      void fn(req, res).catch(next);
    };
  // Allow JSON syntax and formatting in addition to a full-size encoded file.
  app.post("/v1/sessions/:sessionId/files", express.json({ limit: maxSessionFileBase64Length + 1024 }), route(async (req, res) => {
    const ctx = scope(req), sessionId = runtimeIdSchema.parse(req.params.sessionId);
    const { bytes: encoded } = sessionFileUploadSchema.parse(req.body);
    if (encoded.length > maxSessionFileBase64Length)
      throw new RuntimeError(413, "SESSION_FILE_TOO_LARGE", "The session file exceeds the size limit");
    if (encoded.length === 0 || encoded.length % 4 !== 0)
      throw new RuntimeError(400, "INVALID_SESSION_FILE", "Expected a nonempty canonical base64 file");
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded)
      throw new RuntimeError(400, "INVALID_SESSION_FILE", "Expected a nonempty canonical base64 file");
    if (bytes.length > SESSION_FILE_MAX_BYTES)
      throw new RuntimeError(413, "SESSION_FILE_TOO_LARGE", "The session file exceeds the size limit");
    res.status(201).json(await runtime.stageFile(ctx.scope, sessionId, bytes));
  }));
  // Code execution may carry base64-encoded Action file inputs (up to 40MB raw total); keep 32mb global default for all other routes.
  app.post(
    "/v1/code-executions",
    express.json({ limit: "64mb" }),
    route(async (req, res) => {
      const ctx = scope(req),
        headers = runtimeAdmissionHeadersSchema.parse(req.headers);
      res
        .status(202)
        .json(
          await runtime.code.start(
            ctx.host,
            ctx.scope,
            headers["idempotency-key"],
            ctx.correlationId,
            req.body,
          ),
        );
    }),
  );
  app.use(express.json({ limit: "32mb" }));
  app.use("/v1/workspaces", workspaceRouter(runtime, req => scope(req).scope));
  app.get("/v1/logs", route(async (req, res) => {
    identity(req);
    res.json(await runtime.logs.query(req.query));
  }));
  app.get("/health", (_req, res) => {
    res.json({ status: "ready" });
  });
  /** One unsaved connection and model, tried once: the lease lasts this call, and a cancelled call revokes it too. */
  app.post("/v1/models/test", route(async (req, res) => {
    const ctx = scope(req);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const { config, prompt } = await runtime.models.testDraft(ctx.scope.domainId, req.body);
    const lease = await runtime.gateway.lease({ [config.name]: litellmEntry(config) });
    try {
      const result = config.type === "embedding"
        ? { type: "embedding" as const, dimensions: (await runtime.gateway.embeddings(lease, config.name, [prompt],
          config.dimensions!, controller.signal, "MODEL_TEST_FAILED")).dimensions }
        : await runtime.gateway.chat(lease, config.name, prompt, ctx.correlationId, controller.signal);
      if (!controller.signal.aborted) res.json(result);
    } finally {
      await runtime.gateway.release(lease);
    }
  }));
  app.post("/v1/models/describe", route(async (req, res) => {
    const ctx = scope(req);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    res.json(await runtime.models.describeDraft(ctx.scope.domainId, req.body, runtime.gateway, controller.signal));
  }));
  app.get("/v1/models/migration-map", route(async (req, res) => {
    res.json(await runtime.models.migrationMap(scope(req).scope.domainId));
  }));
  app.post("/v1/models/import-embedding", route(async (req, res) => {
    res.json(await runtime.models.importEmbedding(scope(req).scope.domainId, req.body));
  }));
  app.post("/v1/models/discover", route(async (req, res) => {
    const draft = await runtime.models.discoveryDraft(scope(req).scope.domainId, req.body);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    res.json(await runtime.gateway.discover(draft, controller.signal));
  }));
  /** One direct tool-less chat completion using a configured domain model (e.g., fast column lineage). */
  app.post("/v1/models/chat", route(async (req, res) => {
    const ctx = scope(req);
    const body = z.object({
      model: z.string().min(1).nullish(),
      reasoningLevel: reasoningSelectionSchema.nullish(),
      preferLowestReasoning: z.boolean().optional(),
      systemPrompt: z.string().nullish(),
      prompt: z.string().min(1),
    }).strict().parse(req.body);
    const config = await runtime.models.resolveChat(
      ctx.scope.domainId,
      body.model ?? null,
      body.reasoningLevel ?? null,
      body.preferLowestReasoning === true,
    );
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const lease = await runtime.gateway.lease({ [config.name]: litellmEntry(config) });
    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (body.systemPrompt && body.systemPrompt.trim())
      messages.push({ role: "system", content: body.systemPrompt });
    messages.push({ role: "user", content: body.prompt });
    try {
      const result = await runtime.gateway.chatMessages(lease, config.name, messages, ctx.correlationId, controller.signal);
      if (!controller.signal.aborted) res.json(result);
    } finally {
      await runtime.gateway.release(lease);
    }
  }));
  /** A vector rebuild has no session: its lease lasts the batch, and is revoked when the batch ends or is cancelled. */
  app.post("/v1/models/embeddings", route(async (req, res) => {
    const config = await runtime.models.resolve(scope(req).scope.domainId, null, "embedding");
    const { texts } = runtimeEmbeddingsRequestSchema.parse(req.body);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const lease = await runtime.gateway.lease({ [config.name]: litellmEntry(config) });
    try {
      res.json(await runtime.gateway.embeddings(lease, config.name, texts, config.dimensions!, controller.signal));
    } finally {
      await runtime.gateway.release(lease);
    }
  }));
  app.post("/v1/models/chat-selection/check", route(async (req, res) => {
    const domain = scope(req).scope.domainId;
    const { selections } = chatModelSelectionCheckRequestSchema.parse(req.body);
    res.json({ results: await runtime.models.checkChatSelections(domain, selections) });
  }));
  app.get("/v1/models/options", route(async (req, res) => {
    res.json(await runtime.models.options(scope(req).scope.domainId));
  }));
  app.get("/v1/models/settings", route(async (req, res) => {
    res.json(await runtime.models.get(scope(req).scope.domainId));
  }));
  app.put("/v1/models/settings", route(async (req, res) => {
    res.json(await runtime.models.save(scope(req).scope.domainId, req.body));
  }));
  app.get("/v1/mcp/services/names", route(async (req, res) => {
    res.json(await runtime.mcp.options(scope(req).scope));
  }));
  app.get("/v1/mcp/services", route(async (req, res) => {
    res.json({ services: await runtime.mcp.list(scope(req).scope) });
  }));
  app.post("/v1/mcp/services", route(async (req, res) => {
    res.status(201).json({ service: await runtime.mcp.create(scope(req).scope, req.body) });
  }));
  app.put("/v1/mcp/services/:id", route(async (req, res) => {
    res.json({ service: await runtime.mcp.update(scope(req).scope, runtimeIdSchema.parse(req.params.id), req.body) });
  }));
  app.delete("/v1/mcp/services/:id", route(async (req, res) => {
    await runtime.mcp.delete(scope(req).scope, runtimeIdSchema.parse(req.params.id));
    res.status(204).end();
  }));
  app.get("/v1/mcp/services/:id/tools", route(async (req, res) => {
    const ctx = scope(req), id = runtimeIdSchema.parse(req.params.id);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const tools = await runtime.mcp.discover(ctx.scope, id, ctx.correlationId, controller.signal);
    if (!controller.signal.aborted) res.json({ tools });
  }));
  app.get(
    "/v1/code-executions/:id",
    route(async (req, res) => {
      res.json(
        await runtime.code.get(
          scope(req).scope,
          runtimeIdSchema.parse(req.params.id),
        ),
      );
    }),
  );
  app.get(
    "/v1/code-executions/:id/outputs/:name",
    route(async (req, res) => {
      res
        .type("text/plain")
        .send(
          await runtime.code.output(
            scope(req).scope,
            runtimeIdSchema.parse(req.params.id),
            req.params.name,
          ),
        );
    }),
  );
  app.post(
    "/v1/code-executions/:id/cancel",
    route(async (req, res) => {
      res.json(
        await runtime.code.cancel(
          scope(req).scope,
          runtimeIdSchema.parse(req.params.id),
        ),
      );
    }),
  );
  app.post(
    "/v1/code-execution-intents/:id/cancel",
    route(async (req, res) => {
      await runtime.code.closeIntent(
        scope(req).scope,
        runtimeIdSchema.parse(req.params.id),
      );
      res.status(204).end();
    }),
  );
  app.post(
    "/v1/skills",
    route(async (req, res) => {
      const { host } = identity(req);
      res
        .status(201)
        .json(
          await runtime.registry.register(
            host,
            typeof req.headers["x-domain-id"] === "string"
              ? req.headers["x-domain-id"]
              : undefined,
            req.body,
          ),
        );
    }),
  );
  app.get("/v1/history", route(async (req, res) => {
    const ctx = scope(req);
    res.json(await runtime.store.searchHistory(ctx.scope, ctx.host.domainHistory === true,
      runtimeHistoryQuerySchema.parse(req.query)));
  }));
  app.get("/v1/history/:hostId/:runId", route(async (req, res) => {
    const ctx = scope(req);
    res.json(await runtime.store.history(ctx.scope, ctx.host.domainHistory === true,
      req.params.hostId, runtimeIdSchema.parse(req.params.runId)));
  }));
  app.get("/v1/history/:hostId/:runId/artifacts/:artifactId/content", route(async (req, res) => {
    const ctx = scope(req);
    const record = await runtime.store.history(ctx.scope, ctx.host.domainHistory === true,
      req.params.hostId, runtimeIdSchema.parse(req.params.runId));
    const id = runtimeIdSchema.parse(req.params.artifactId);
    const artifact = record.artifacts.find(item => item.id === id);
    if (!artifact) throw new RuntimeError(404, "NOT_FOUND", "Artifact not found");
    res.type(artifact.mediaType).send(await runtime.files.read(artifact));
  }));
  app.post(
    "/v1/sessions",
    route(async (req, res) => {
      const ctx = scope(req);
      const headers = runtimeAdmissionHeadersSchema.parse(req.headers);
      const input = runtimeCreateSessionRequestSchema.parse(req.body);
      res
        .status(201)
        .json(
          await runtime.store.createSession(
            ctx.scope,
            headers["idempotency-key"],
            input.workspaceId,
            input.workspaceId ? workspaceOwner(req) : undefined,
          ),
        );
    }),
  );
  app.post(
    "/v1/sessions/status",
    route(async (req, res) => {
      const ctx = scope(req);
      const { sessionIds } = runtimeSessionStatusesRequestSchema.parse(
        req.body,
      );
      res.json({
        sessions: await runtime.store.sessionStatuses(ctx.scope, sessionIds),
      });
    }),
  );
  app.get(
    "/v1/sessions/run-events",
    route(async (req, res) => {
      const ctx = scope(req);
      res.set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
      let closed = false;
      const write = (frame: RuntimeSessionRunFrame) => {
        if (closed || res.writableEnded || res.destroyed) return;
        res.write(`event: session-run\ndata: ${JSON.stringify(frame)}\n\n`);
      };
      const timer = setInterval(() => {
        if (!closed && !res.destroyed && !res.writableEnded)
          res.write(": heartbeat\n\n");
      }, 15000);
      timer.unref();
      // Register before the first frame: `ready` promises that every later change for this
      // host/domain reaches this connection.
      const unsubscribe = runtime.subscribeSessionRuns(ctx.scope, write);
      res.on("close", () => {
        closed = true;
        clearInterval(timer);
        unsubscribe();
      });
    }),
  );
  function gateway(req:Request) {
    const ctx=scope(req);
    if(!ctx.host.channelGateway) throw new RuntimeError(403,"FORBIDDEN","The channel gateway capability is required");
    return ctx;
  }
  async function ownedGatewayTask(req:Request) {
    const ctx=gateway(req),entry=await runtime.channel.facts.task(ctx.scope.domainId,runtimeIdSchema.parse(req.params.taskId));
    if(!entry) throw new RuntimeError(404,"NOT_FOUND","Task not found");
    if(runtimeIdSchema.parse(req.query.actorId)!==entry.intent.channel.actor.id) throw new RuntimeError(403,"FORBIDDEN","Task authorization does not match");
    return {ctx,entry};
  }
  app.post("/v1/channel/commands",route(async(req,res)=>{
    const ctx=gateway(req),body=z.object({command:agentChannelCommandSchema,actor:agentActorRefSchema,authority:agentAuthoritySchema,language:z.string().min(1),credential:agentCredentialSchema}).strict().parse(req.body);
    if(body.actor.domainId!==ctx.scope.domainId) throw new RuntimeError(403,"CROSS_DOMAIN","Actor belongs to another domain");
    res.json(await runtime.channel.execute(ctx.scope,{kind:"external",actor:body.actor,authority:body.authority,language:body.language,credential:body.credential},body.command));
  }));
  app.get("/v1/channel/tasks/:taskId/actor",route(async(req,res)=>{
    const ctx=gateway(req),entry=await runtime.channel.facts.task(ctx.scope.domainId,runtimeIdSchema.parse(req.params.taskId));
    if(!entry) throw new RuntimeError(404,"NOT_FOUND","Task not found");
    res.json({actor:entry.intent.channel.actor});
  }));
  app.get("/v1/channel/providers/:providerId/sessions/:sessionId/actor",route(async(req,res)=>{
    const ctx=gateway(req),ref={providerId:z.string().min(1).parse(req.params.providerId),sessionId:runtimeIdSchema.parse(req.params.sessionId)};
    res.json({actor:(await runtime.channel.facts.binding(runtime.channel.scope(ref,ctx.scope.domainId),ref.sessionId)).actor});
  }));
  app.get("/v1/channel/tasks/:taskId/events",route(async(req,res)=>{
    const {ctx,entry}=await ownedGatewayTask(req);
    res.set({"Content-Type":"text/event-stream","Cache-Control":"no-cache, no-transform","X-Accel-Buffering":"no"});res.flushHeaders();
    let closed=false,queue=Promise.resolve();
    const send=()=>{queue=queue.then(async()=>{
      if(closed) return;
      const task=await runtime.channel.execute(ctx.scope,{kind:"external",actor:entry.intent.channel.actor,authority:{classNames:[],executionKind:"live"},language:entry.intent.language,credential:{token:null,apiKey:null}},{op:"read",taskId:entry.intent.id});
      if(!closed) res.write(`event: task\ndata: ${JSON.stringify({type:"task_snapshot",task})}\n\n`);
    }).catch(error=>{if(!closed){res.write(`event: task\ndata: ${JSON.stringify({type:"error",error:{code:error instanceof RuntimeError?error.code:"INTERNAL_ERROR",message:error instanceof Error?error.message:"Task projection failed"}})}\n\n`);res.end();}});};
    const detach=runtime.channel.subscribe(entry.scope,entry.intent.session.sessionId,send);send();
    const timer=setInterval(()=>res.write(": heartbeat\n\n"),15000);timer.unref();
    res.on("close",()=>{closed=true;clearInterval(timer);detach();});
  }));
  app.get("/v1/channel/tasks/:taskId/files/:fileId",route(async(req,res)=>{
    const {entry}=await ownedGatewayTask(req),response=await runtime.channel.file(entry.intent,runtimeIdSchema.parse(req.params.fileId));
    res.type(response.headers.get("content-type") || "application/octet-stream");
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>).pipe(res);
  }));
  app.get("/v1/channel/intents/:runId",route(async(req,res)=>{
    res.json(await runtime.channel.facts.intent(scope(req).scope,runtimeIdSchema.parse(req.params.runId)));
  }));
  app.get("/v1/channel/sessions/:sessionId/intents/:runId",route(async(req,res)=>{
    const ctx=scope(req),sessionId=runtimeIdSchema.parse(req.params.sessionId),intent=await runtime.channel.facts.intent(ctx.scope,runtimeIdSchema.parse(req.params.runId));
    if(intent.session.sessionId!==sessionId) throw new RuntimeError(404,"NOT_FOUND","Execution intent not found");
    res.json(intent);
  }));
  app.post("/v1/channel/runs/:runId/stop-model",route(async(req,res)=>{
    const ctx=scope(req);z.object({}).strict().parse(req.body);
    await runtime.channel.stopModel(ctx.scope,runtimeIdSchema.parse(req.params.runId));res.json({accepted:true});
  }));
  app.post("/v1/channel/runs/:runId/changed",route(async(req,res)=>{
    const ctx=scope(req),body=z.object({kind:z.enum(["delivery","quality","progress"])}).strict().parse(req.body);
    await runtime.channel.changed(ctx.scope,runtimeIdSchema.parse(req.params.runId),body.kind);
    res.json({accepted:true});
  }));
  app.post("/v1/channel/sessions/:sessionId/workspace", route(async (req, res) => {
    const ctx = scope(req), id = runtimeIdSchema.parse(req.params.sessionId);
    const { workspaceId, ownerId } = z.object({ workspaceId: runtimeIdSchema, ownerId: z.string().min(1) }).strict().parse(req.body);
    await runtime.workspaces.get(ctx.scope, ownerId, workspaceId);
    const result = await runtime.store.pool.query(`UPDATE ${runtime.store.table("sessions")} SET workspace_id=$4 WHERE host_id=$1 AND domain_id=$2 AND id=$3 AND (workspace_id IS NULL OR workspace_id=$4) AND active_run_id IS NULL RETURNING id`, [ctx.scope.hostId,ctx.scope.domainId,id,workspaceId]);
    if (!result.rowCount) throw new RuntimeError(409,"WORKSPACE_CHANGED","Session workspace cannot change");
    res.json({ accepted: true });
  }));
  const taskProcess = (req: Request) => runtime.channel.process(scope(req).scope,
    runtimeIdSchema.parse(req.params.sessionId), runtimeIdSchema.parse(req.params.taskId));
  app.get("/v1/channel/sessions/:sessionId/tasks/:taskId/process/admission", route(async (req, res) => {
    await taskProcess(req);
    res.status(204).end();
  }));
  app.get("/v1/channel/sessions/:sessionId/tasks/:taskId/process", route(async (req, res) => {
    const target = await taskProcess(req);
    res.json(await runtime.snapshot(target.scope, target.runId));
  }));
  app.get("/v1/channel/sessions/:sessionId/tasks/:taskId/process/events", route(async (req, res) => {
    const target = await taskProcess(req);
    const after = readEventSubscription(req.query);
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" }); res.flushHeaders();
    const detach = await runtime.subscribe(target.scope, target.runId, after.afterSeq, after.streamId, frame => res.write(`event: runtime\ndata: ${JSON.stringify(frame)}\n\n`));
    const timer = setInterval(() => res.write(": heartbeat\n\n"),15000); timer.unref();
    res.on("close", () => { clearInterval(timer); detach(); });
  }));
  app.post("/v1/channel/sessions/:sessionId/bind", route(async (req, res) => {
    const ctx = scope(req), id = runtimeIdSchema.parse(req.params.sessionId);
    const body = z.object({ agent: agentRefSchema, actor: agentActorRefSchema }).strict().parse(req.body);
    if (ctx.scope.domainId !== body.actor.domainId || runtime.channel.provider(body.agent.providerId).hostId !== ctx.scope.hostId) throw new RuntimeError(403, "CROSS_DOMAIN", "Caller and provider must belong to this scope");
    await runtime.store.session(ctx.scope,id);
    const previous = (await runtime.store.pool.query(`SELECT channel FROM ${runtime.store.table("sessions")} WHERE host_id=$1 AND domain_id=$2 AND id=$3`, [ctx.scope.hostId,ctx.scope.domainId,id])).rows[0].channel;
    await runtime.channel.facts.bind(ctx.scope, id, { ...body, parent: previous?.parent ?? null });
    res.json({ accepted: true });
  }));
  app.post("/v1/channel/user-questions", route(async (req,res) => {
    const ctx = scope(req), headers = runtimeAdmissionHeadersSchema.parse(req.headers);
    res.status(201).json(await runtime.channel.userQuestion(ctx.scope,headers["idempotency-key"],agentUserQuestionRequestSchema.parse(req.body)));
  }));
  app.get("/v1/channel/user-questions/:questionId/answers/:answerId",route(async(req,res) => {
    res.json(await runtime.channel.facts.userAnswer(scope(req).scope,runtimeIdSchema.parse(req.params.questionId),runtimeIdSchema.parse(req.params.answerId)));
  }));
  app.post("/v1/channel/sessions/:sessionId/runs", route(async (req, res) => {
    const ctx = scope(req), headers = runtimeAdmissionHeadersSchema.parse(req.headers);
    const body = z.object({ channel: agentRunContextSchema, language: z.string().min(1), input: agentInputSchema, replyTo: runtimeIdSchema.optional(), selectedOption: z.number().int().nonnegative().optional(), credential: agentCredentialSchema.optional(), credentialFrom: runtimeIdSchema.optional(), context: z.record(z.unknown()).optional(), presentationBinding: presentationBindingSchema.optional() }).strict().parse(req.body);
    if (Boolean(body.credential) === Boolean(body.credentialFrom)) throw new RuntimeError(400,"INVALID_REQUEST","Provide exactly one initiating credential or source execution");
    const entry = body.credentialFrom ? await runtime.channel.facts.task(ctx.scope.domainId,body.credentialFrom) : null;
    if(body.credentialFrom && !entry)throw new RuntimeError(404,"NOT_FOUND","Source execution not found");
    if(entry && entry.scope.hostId!==ctx.scope.hostId && !ctx.host.channelGateway)throw new RuntimeError(403,"FORBIDDEN","Cross-provider admission requires the channel gateway");
    const source=entry?.intent;
    const channel = source ? {...body.channel,root:source.channel.root,userRecipient:source.channel.userRecipient ?? null} : body.channel;
    const credential = body.credential ?? runtime.channel.credential(source!.channel);
    res.status(202).json(await runtime.channel.request(ctx.scope, runtimeIdSchema.parse(req.params.sessionId), headers["idempotency-key"], channel, body.replyTo ? {role:"notification",kind:"agent-answer",source:{kind:"user"},content:body.input.content,timestamp:body.input.timestamp,replyTo:body.replyTo,selectedOption:body.selectedOption,respondent:channel.actor} : body.input, body.language, body.context as import("@ontomato/contracts/agent-channel").AgentRunIntent["context"], credential, source?.executionUserId, source ? undefined : body.presentationBinding));
  }));
  app.get("/v1/channel/sessions/:sessionId/runs/:runId/chain", route(async (req, res) => {
    const ctx = scope(req);
    res.json(await runtime.channel.chainStatus(ctx.scope,
      runtimeIdSchema.parse(req.params.sessionId), runtimeIdSchema.parse(req.params.runId)));
  }));
  app.post("/v1/channel/sessions/:sessionId/runs/:runId/chain/cancel", route(async (req, res) => {
    const ctx = scope(req);
    z.object({}).strict().parse(req.body);
    await runtime.channel.cancelChain(ctx.scope,
      runtimeIdSchema.parse(req.params.sessionId), runtimeIdSchema.parse(req.params.runId));
    res.json({ accepted: true });
  }));
  app.get("/v1/channel/sessions/:sessionId/tasks", route(async (req, res) => {
    res.json(await runtime.channel.tasks(scope(req).scope, runtimeIdSchema.parse(req.params.sessionId)));
  }));
  app.get("/v1/channel/sessions/:sessionId/events", route(async (req, res) => {
    const ctx = scope(req), sessionId = runtimeIdSchema.parse(req.params.sessionId);
    await runtime.store.session(ctx.scope, sessionId);
    let closed = false;
    let changed = false;
    let send = () => { changed = true; };
    let timer: ReturnType<typeof setInterval> | undefined;
    const detach = runtime.channel.subscribe(ctx.scope, sessionId, () => send());
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      detach();
    };
    res.once("close", close);

    const writeSnapshot = (snapshot: Awaited<ReturnType<typeof runtime.channel.tasks>>) =>
      res.write(`event: tasks\ndata: ${JSON.stringify({ ...snapshot, type: "tasks_snapshot", settled: false })}\n\n`);
    try {
      const initial = await runtime.channel.tasks(ctx.scope, sessionId);
      if (closed) return;
      res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
      res.write('event: ready\ndata: {"type":"ready"}\n\n');
      writeSnapshot(initial);
    } catch (error) {
      close();
      throw error;
    }

    let queue = Promise.resolve();
    send = () => {
      queue = queue.then(async () => {
        if (closed) return;
        const snapshot = await runtime.channel.tasks(ctx.scope, sessionId);
        if (!closed) writeSnapshot(snapshot);
      }).catch(error => {
        if (closed) return;
        close();
        runtimeLogger.error("Channel projection failed", runtimeDiagnostic(error));
        if (error instanceof RuntimeError && error.code === "DELEGATED_TASK_NAME_MISSING") {
          const data = { type: "error", error: { code: error.code, message: error.message } };
          res.end(`event: tasks\ndata: ${JSON.stringify(data)}\n\n`);
        } else res.destroy(error);
      });
    };
    if (changed) send();
    timer = setInterval(() => res.write(": heartbeat\n\n"), 15000);
    timer.unref();
  }));
  app.get("/v1/sessions/:sessionId/history", route(async (req, res) => {
    res.json(await runtime.history(scope(req).scope, runtimeIdSchema.parse(req.params.sessionId), sessionHistoryQuerySchema.parse(req.query)));
  }));
  app.get(
    "/v1/sessions/:sessionId",
    route(async (req, res) => {
      res.json(
        await runtime.session(
          scope(req).scope,
          runtimeIdSchema.parse(req.params.sessionId),
        ),
      );
    }),
  );
  app.delete(
    "/v1/sessions/:sessionId",
    route(async (req, res) => {
      const ctx = scope(req);
      const sessionId = runtimeIdSchema.parse(req.params.sessionId);
      await runtime.deleteSession(ctx.scope, sessionId);
      runtime.channel.releaseSession(ctx.scope, sessionId);
      res.status(204).end();
    }),
  );
  app.post(
    "/v1/sessions/:sessionId/runs",
    route(async (req, res) => {
      const ctx = scope(req);
      const headers = runtimeAdmissionHeadersSchema.parse(req.headers);
      res
        .status(202)
        .json(
          await runtime.start(
            ctx.host,
            ctx.scope,
            runtimeIdSchema.parse(req.params.sessionId),
            headers["idempotency-key"],
            ctx.correlationId,
            req.body,
          ),
        );
    }),
  );
  app.post("/v1/runs/messages", route(async (req, res) => {
    const { runIds } = runtimeRunMessagesRequestSchema.parse(req.body);
    res.json({ runs: await runtime.store.runMessages(scope(req).scope, runIds) });
  }));
  app.get("/v1/runs/:runId/final-reply", route(async (req, res) => {
    res.json(await runtime.store.finalReply(scope(req).scope, runtimeIdSchema.parse(req.params.runId)));
  }));
  app.get(
    "/v1/runs/:runId/status",
    route(async (req, res) => {
      const query = runtimeRunStatusQuerySchema.parse(req.query);
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const run = await runtime.runStatus(
        scope(req).scope,
        runtimeIdSchema.parse(req.params.runId),
        query.waitFor ? { timeoutMs: query.timeoutMs ?? 30000, signal: gone.signal } : undefined,
      );
      if (!res.writableEnded && !gone.signal.aborted) res.json({ run });
    }),
  );
  app.get(
    "/v1/runs/:runId",
    route(async (req, res) => {
      res.json(
        await runtime.snapshot(
          scope(req).scope,
          runtimeIdSchema.parse(req.params.runId),
        ),
      );
    }),
  );
  app.post(
    "/v1/sessions/:sessionId/run-intents/:runId/cancel",
    route(async (req, res) => {
      const { executionKind } = z.object({
        executionKind: agentAuthoritySchema.shape.executionKind.optional(),
      }).strict().parse(req.body);
      await runtime.closeRunIntent(
        scope(req).scope,
        runtimeIdSchema.parse(req.params.sessionId),
        runtimeIdSchema.parse(req.params.runId),
        executionKind,
      );
      res.status(204).end();
    }),
  );
  app.post(
    "/v1/runs/:runId/cancel",
    route(async (req, res) => {
      z.object({}).strict().parse(req.body);
      res.json(
        await runtime.cancel(
          scope(req).scope,
          runtimeIdSchema.parse(req.params.runId),
        ),
      );
    }),
  );
  app.get(
    "/v1/artifacts/:artifactId/content",
    route(async (req, res) => {
      const artifact = await runtime.store.artifact(
        scope(req).scope,
        runtimeIdSchema.parse(req.params.artifactId),
      );
      const bytes = await runtime.files.read(artifact);
      res.setHeader("Content-Type", artifact.mediaType);
      res.setHeader("ETag", `"${artifact.sha256}"`);
      res.setHeader("Content-Length", artifact.size);
      res.send(bytes);
    }),
  );
  app.get("/v1/runs/:runId/produced-artifacts", route(async (req, res) => {
    const caller = scope(req).scope;
    const runId = runtimeIdSchema.parse(req.params.runId);
    await runtime.store.run(caller, runId);
    res.json(await runtime.store.artifacts(caller, runId));
  }));
  app.get(
    "/v1/runs/:runId/artifacts",
    route(async (req, res) => {
      const ctx = scope(req),
        id = runtimeIdSchema.parse(req.params.runId);
      const atSeq =
        req.query.atSeq === undefined
          ? undefined
          : z.coerce.number().int().nonnegative().parse(req.query.atSeq);
      const target =
        req.query.path === undefined
          ? undefined
          : z.string().parse(req.query.path);
      const checkOtherRuns = z.literal("true").optional().parse(req.query.checkOtherRuns);
      const artifacts = await runtime.store.resolveArtifacts(ctx.scope, id, target, atSeq);
      const samePathInAnotherRun = checkOtherRuns && target !== undefined && atSeq === undefined
        && !artifacts.some(artifact => artifact.runId === id)
        ? await runtime.store.hasArtifactInAnotherRun(ctx.scope, id, target)
        : undefined;
      res.json({ artifacts, ...(samePathInAnotherRun && { samePathInAnotherRun }) });
    }),
  );
  app.get(
    "/v1/artifacts/:artifactId",
    route(async (req, res) => {
      res.json(
        await runtime.store.artifact(
          scope(req).scope,
          runtimeIdSchema.parse(req.params.artifactId),
        ),
      );
    }),
  );
  app.get(
    "/v1/runs/:runId/events",
    route(async (req, res) => {
      const ctx = scope(req);
      const runId = runtimeIdSchema.parse(req.params.runId);
      const cursor = readEventSubscription(req.query);
      // Subscribe before any header is sent: a rejected subscription must stay an HTTP error rather
      // than an empty 200 stream. Frames arriving before the stream opens are buffered in order.
      const buffered: RuntimeStreamFrame[] = [];
      let open = false;
      let closed = false;
      let unsubscribe = () => {};
      let timer: ReturnType<typeof setInterval> | undefined;
      const write = (frame: RuntimeStreamFrame) => {
        if (closed || res.writableEnded || res.destroyed) return;
        res.write(
          `${frame.type === "event" ? `id: ${frame.envelope.cursor.seq}\n` : ""}event: runtime\ndata: ${JSON.stringify(frame)}\n\n`,
        );
        if (
          frame.type === "snapshot_required" ||
          frame.envelope.event.type === "agent_end"
        ) {
          // Stop the heartbeat before ending the response. Otherwise the timer can fire between
          // end() and the socket close event, writing after end and crashing the runtime with
          // ERR_STREAM_WRITE_AFTER_END.
          closed = true;
          if (timer) clearInterval(timer);
          unsubscribe();
          res.end();
        }
      };
      res.on("close", () => {
        closed = true;
        if (timer) clearInterval(timer);
        unsubscribe();
      });
      unsubscribe = await runtime.subscribe(
        ctx.scope,
        runId,
        cursor.afterSeq,
        cursor.streamId,
        (frame) => {
          if (open) write(frame);
          else buffered.push(frame);
        },
      );
      res.set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
      timer = setInterval(() => {
        if (!closed && !res.destroyed && !res.writableEnded)
          res.write(": heartbeat\n\n");
      }, 15000);
      timer.unref();
      open = true;
      for (const frame of buffered) write(frame);
      if (closed) unsubscribe();
      if (
        (await runtime.store.run(ctx.scope, runId)).run.status !== "running" &&
        !res.writableEnded
      )
        res.end();
    }),
  );
  app.use((_req, _res, next) =>
    next(new RuntimeError(404, "NOT_FOUND", "Runtime endpoint not found")),
  );
  app.use(
    (error: unknown, req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if ((error as { code?: string }).code === "55P03")
        error = new RuntimeError(409, "WORKSPACE_BUSY", "Workspace is being modified");
      if ((error as { type?: string }).type === "entity.too.large")
        error = new RuntimeError(413, "REQUEST_TOO_LARGE", "The request body exceeds the size limit");
      const status =
        (error instanceof RuntimeError || error instanceof LogQueryError)
          ? error.status
          : error instanceof z.ZodError || error instanceof SyntaxError
            ? 400
            : 500;
      const code =
        (error instanceof RuntimeError || error instanceof LogQueryError)
          ? error.code
          : status === 400
            ? req.path === "/v1/logs" ? "INVALID_LOG_QUERY" : "INVALID_REQUEST"
            : req.path === "/v1/logs" ? "LOG_QUERY_FAILED" : "INTERNAL_ERROR";
      if (status >= 500 && !(error instanceof LogQueryError)) runtimeLogger.error("request failed", runtimeDiagnostic(error));
      // Never echo validation inputs, provider headers, body-parser text or a stack.
      res.status(status).json({
        error: {
          code,
          message:
            (error instanceof RuntimeError || error instanceof LogQueryError)
              ? error.message
              : status === 400
                ? "Invalid request"
                : "Runtime request failed",
        },
        correlationId: getServiceLogContext().correlationId,
      });
    },
  );
  return app;
}
