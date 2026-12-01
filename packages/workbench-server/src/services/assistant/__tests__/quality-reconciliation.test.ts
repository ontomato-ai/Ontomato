import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assistantService } from "../service";
import { assistantStore, type AssistantOwner, type TurnRow } from "../store";
import { agentChannelService } from "../../agent-host/channel";
import { RuntimeClient } from "../../../infrastructure/agent-runtime/client";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { HttpError } from "../../../utils/errors";
import { configureI18n } from "../../../i18n";
import { appTextEn } from "../../../i18n/app-text-en";
import { en, enLocaleMeta } from "../../../i18n/locales/en";

const backendRoute = vi.hoisted(() => new Map<string, () => unknown>());
const backendCalls = vi.hoisted(() => [] as Array<{ method: string; path: string; body?: unknown }>);

vi.mock("../../../utils/backend-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../utils/backend-client")>()),
  backendGet: async (path: string) => {
    backendCalls.push({ method: "GET", path });
    const handler = backendRoute.get(path);
    return { headers: new Headers(), status: 200, statusText: "OK", text: JSON.stringify(handler ? handler() : null) };
  },
  backendPost: async (path: string, _url: string, body: unknown) => {
    backendCalls.push({ method: "POST", path, body });
    const handler = backendRoute.get(path);
    return { headers: new Headers(), status: 200, statusText: "OK", text: JSON.stringify(handler ? handler() : null) };
  },
}));
vi.mock("../governance", () => ({ closeGovernanceWindow: vi.fn() }));
vi.mock("../authoring", () => ({ closeAuthoringRun: vi.fn() }));
vi.mock("../skills", () => ({ prepareAssistantSkills: vi.fn() }));
vi.mock("../../agent-host/caller", () => ({
  restoreAgentCaller: vi.fn(async (actor: { id: string; domainId: string }) => ({
    owner: { userId: actor.id, domainId: actor.domainId },
    credentials: { token: "fixture-token" },
    expiresAt: Date.now() + 60_000,
  })),
}));

configureI18n({
  defaultLocale: "en",
  languageSwitchEnabled: false,
  appTextLocale: "en",
  packs: { en: { messages: { ...en, ...appTextEn }, ...enLocaleMeta } },
});

const owner: AssistantOwner = { domainId: "domain-a", userId: "77777777-7777-4777-8777-777777777777" };
const sessionId = "11111111-1111-4111-8111-111111111111";
const replyId = "22222222-2222-4222-8222-222222222222";
const retrievalId = "33333333-3333-4333-8333-333333333333";
const retrievalRunId = "44444444-4444-4444-8444-444444444444";
const outputId = "55555555-5555-4555-8555-555555555555";
const qualityJobId = "66666666-6666-4666-8666-666666666666";

function makeTurn(overrides: Partial<TurnRow> = {}): TurnRow & AssistantOwner {
  return {
    id: replyId,
    session_id: sessionId,
    request_seq: 0,
    retrieval_scope_id: replyId,
    governance_record_id: null,
    input_hash: "hash",
    class_names: [],
    admitted: true,
    settled: false,
    quality_pending: false,
    created_at: new Date("2026-12-01T10:00:00Z"),
    domainId: owner.domainId,
    userId: owner.userId,
    ...overrides,
  };
}

describe("assistant quality reconciliation", () => {
  const turns = new Map<string, TurnRow & AssistantOwner>();

  beforeEach(() => {
    process.env.API_BASE_URL = "https://ontology.test";
    backendRoute.clear();
    backendCalls.length = 0;
    turns.clear();

    vi.spyOn(assistantStore, "turn").mockImplementation(async (id) => {
      const row = turns.get(id);
      if (!row) throw new HttpError(404, "Run not found");
      return row;
    });
    vi.spyOn(assistantStore, "domainTurn").mockImplementation(async (id, domainId) => {
      const row = turns.get(id);
      if (!row || row.domainId !== domainId) throw new HttpError(404, "Run not found");
      return row;
    });
    vi.spyOn(assistantStore, "turns").mockImplementation(async (sid) =>
      [...turns.values()].filter((row) => row.session_id === sid && row.admitted),
    );
    vi.spyOn(assistantStore, "session").mockResolvedValue({ id: sessionId } as never);
    vi.spyOn(assistantStore, "settled").mockImplementation(async (id) => {
      const row = turns.get(id);
      if (row) row.settled = true;
    });
    vi.spyOn(assistantStore, "markQualityPending").mockImplementation(async (id) => {
      const row = turns.get(id);
      if (row) row.quality_pending = true;
    });
    vi.spyOn(assistantStore, "clearQualityPending").mockImplementation(async (id) => {
      const row = turns.get(id);
      if (row) row.quality_pending = false;
    });
    vi.spyOn(assistantStore, "unsettled").mockImplementation(async (_limit, after) =>
      [...turns.values()].filter((row) => !row.settled && (!after || row.id > after.id)),
    );
    vi.spyOn(assistantStore, "qualityPending").mockImplementation(async (_limit, after) =>
      [...turns.values()].filter((row) => row.settled && row.quality_pending && (!after || row.id > after.id)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("converges interrupted quality and releases the runtime credential chain in one reconcile cycle when all backend notices are lost", async () => {
    turns.set(replyId, makeTurn());

    // Simulate runtime in-memory credential chain retained for the reply while quality is running.
    const runtimeChains = new Set<string>([replyId]);
    const runtimeAnnouncements: string[] = [];
    let qualityStatus: "running" | "failed" = "running";

    backendRoute.set(`/ontology/retrieval-callers/${replyId}/quality`, () => ({
      quality: [
        {
          kind: "quality",
          id: qualityJobId,
          parentTaskId: retrievalRunId,
          status: qualityStatus,
          error: qualityStatus === "failed" ? { code: "INTERRUPTED", message: "Service restarted" } : null,
          createdAt: "2026-12-01T10:00:05Z",
          process: { mode: "none" },
          checks: { datasets: [{ id: outputId, title: "Sales" }] },
        },
      ],
      qualityResults: [],
      settled: qualityStatus !== "running",
    }));

    const stoppedRunSnapshot = {
      run: { id: replyId, sessionId, status: "stopped", stopReason: "stop", answerMessageId: "answer" },
      messages: [
        { id: "answer", message: { role: "assistant", content: [{ type: "text", text: "Result: [Sales](outputs/agents/t/sales.dataset.json)" }] } },
      ],
      artifacts: [],
    };
    vi.spyOn(RuntimeClient.prototype, "run").mockResolvedValue(stoppedRunSnapshot as never);
    vi.spyOn(assistantService, "resolve").mockResolvedValue({
      artifact: { id: "art-1" } as RuntimeArtifact,
    });
    vi.spyOn(assistantService, "formalOutput").mockResolvedValue({
      scopeId: replyId,
      retrievalId,
      runId: retrievalRunId,
      outputId,
    });

    const runtimeRequest = vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async (path, method, body) => {
      if (path === `/v1/channel/runs/${replyId}/changed` && method === "POST") {
        expect(body).toEqual({ kind: "quality" });
        runtimeAnnouncements.push(replyId);
        // Mirror AgentChannel.notify(): announce tasks snapshot and call workbench read to check settlement.
        const delivery = await agentChannelService.read(
          {
            execution: { session: { providerId: "workbench", sessionId }, runId: replyId },
            actor: { id: owner.userId, domainId: owner.domainId },
          },
          owner.domainId,
        );
        if ("settled" in delivery && delivery.settled) runtimeChains.delete(replyId);
        return { accepted: true };
      }
      throw new Error(`Unexpected runtime call: ${method} ${path}`);
    });

    // 1. Reply settles and enqueues quality check; no backend quality-changed notification ever arrives.
    await assistantService.settleTurn(replyId, owner, sessionId);
    expect(turns.get(replyId)?.settled).toBe(true);
    expect(turns.get(replyId)?.quality_pending).toBe(true);

    // Runtime read right after settle sees quality still running, so credential chain stays retained.
    const initialRead = await agentChannelService.read(
      {
        execution: { session: { providerId: "workbench", sessionId }, runId: replyId },
        actor: { id: owner.userId, domainId: owner.domainId },
      },
      owner.domainId,
    );
    expect(initialRead).toMatchObject({ settled: false, status: "completed" });
    expect(runtimeChains.has(replyId)).toBe(true);

    // 2. Reconcile while quality is still running: keeps quality_pending=true and does not signal runtime.
    await assistantService.reconcile();
    expect(turns.get(replyId)?.quality_pending).toBe(true);
    expect(runtimeRequest).not.toHaveBeenCalled();
    expect(runtimeChains.has(replyId)).toBe(true);

    // 3. Backend restarts and marks the quality job interrupted (projected as failed) WITHOUT sending quality-changed.
    qualityStatus = "failed";

    // 4. Next reconcile pass detects quality settled, signals runtime, UI tasks snapshot shows failed/interrupted,
    // runtime releases the credential chain, and workbench clears quality_pending.
    await assistantService.reconcile();
    expect(runtimeRequest).toHaveBeenCalledWith(`/v1/channel/runs/${replyId}/changed`, "POST", { kind: "quality" });
    expect(runtimeAnnouncements).toEqual([replyId]);
    expect(runtimeChains.has(replyId)).toBe(false);
    expect(turns.get(replyId)?.quality_pending).toBe(false);

    vi.spyOn(assistantService, "channelTasks").mockResolvedValue({ sessionId, tasks: [], qualityResults: [] });
    const snapshot = (await assistantService.tasks(sessionId, owner)).snapshot;
    expect(snapshot.tasks).toEqual([
      expect.objectContaining({
        kind: "quality",
        id: qualityJobId,
        status: "failed",
        error: { code: "INTERRUPTED", message: "Service restarted" },
      }),
    ]);

    // 5. Subsequent reconcile pass does not re-query backend or re-signal runtime.
    backendCalls.length = 0;
    runtimeRequest.mockClear();
    await assistantService.reconcile();
    expect(backendCalls).toEqual([]);
    expect(runtimeRequest).not.toHaveBeenCalled();
  });

  it("keeps quality_pending when runtime signaling fails transiently, and clears it on 404", async () => {
    turns.set(replyId, makeTurn({ settled: true, quality_pending: true }));
    backendRoute.set(`/ontology/retrieval-callers/${replyId}/quality`, () => ({
      quality: [],
      qualityResults: [],
      settled: true,
    }));

    const runtimeRequest = vi.spyOn(RuntimeClient.prototype, "request")
      .mockRejectedValueOnce(new HttpError(503, "Runtime unavailable"))
      .mockRejectedValueOnce(new HttpError(404, "Agent execution not found"));

    await assistantService.reconcile();
    expect(turns.get(replyId)?.quality_pending).toBe(true);

    await assistantService.reconcile();
    expect(turns.get(replyId)?.quality_pending).toBe(false);
    expect(runtimeRequest).toHaveBeenCalledTimes(2);
  });

  it("clears quality_pending on fast-path qualityChanged only after quality is settled", async () => {
    turns.set(replyId, makeTurn({ settled: true, quality_pending: true }));
    let settled = false;
    backendRoute.set(`/ontology/retrieval-callers/${replyId}/quality`, () => ({
      quality: [],
      qualityResults: [],
      settled,
    }));
    vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({ accepted: true });

    await assistantService.qualityChanged(replyId, owner.domainId);
    expect(turns.get(replyId)?.quality_pending).toBe(true);

    settled = true;
    await assistantService.qualityChanged(replyId, owner.domainId);
    expect(turns.get(replyId)?.quality_pending).toBe(false);
  });

  it("does not mark quality_pending when a finished answer cites no formal datasets", async () => {
    turns.set(replyId, makeTurn());
    vi.spyOn(RuntimeClient.prototype, "run").mockResolvedValue({
      run: { id: replyId, sessionId, status: "stopped", stopReason: "stop", answerMessageId: "answer" },
      messages: [{ id: "answer", message: { role: "assistant", content: [{ type: "text", text: "Plain answer." }] } }],
    } as never);

    await assistantService.settleTurn(replyId, owner, sessionId);
    expect(turns.get(replyId)?.settled).toBe(true);
    expect(turns.get(replyId)?.quality_pending).toBe(false);
  });
});
