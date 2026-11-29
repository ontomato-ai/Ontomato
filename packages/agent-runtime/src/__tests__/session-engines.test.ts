import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeLimitsSchema } from "@ontomato/contracts/agent-runtime-code";
import type { RuntimeMessage } from "@ontomato/contracts/agent-runtime-messages";
import {
  NativeSessionMissing,
  type HarnessCapabilities,
  type HarnessOpenRequest,
  type HarnessPlugin,
  type HarnessProcess,
  type HarnessSession,
} from "../adapters/contract";
import { HarnessRegistry } from "../adapters/registry";
import { ModelGatewayClient } from "../gateway-client";
import { resolvedModel, type LitellmEntry, type ModelLease } from "../model";
import type { OpenSessionSandbox } from "../sandbox";
import { SessionEngines } from "../session-engines";
import type { RuntimeStore } from "../store";

const gatewayBaseUrl = "http://127.0.0.1:4100";

const stubCapabilities: HarnessCapabilities = {
  version: "stub 1.0.0",
  entries: {
    open: "supported",
    startTurn: "supported",
    messages: "supported",
    interrupt: "supported",
    stopReason: "supported",
    close: "supported",
    steer: "supported",
    platformTools: "supported",
    gatewayModel: "supported",
    skills: "supported",
    usage: "supported",
    optionalDetails: "supported",
  },
};

function createStubHarness() {
  let nextRef = 0;
  const openRequests: HarnessOpenRequest[] = [];
  const closedRefs: string[] = [];
  const missingRefs = new Set<string>();

  const plugin: HarnessPlugin = {
    id: "stub",
    capabilities: stubCapabilities,
    async open(request: HarnessOpenRequest): Promise<HarnessSession> {
      openRequests.push(request);
      if (request.engineRef !== null && missingRefs.has(request.engineRef)) {
        throw new NativeSessionMissing();
      }
      const engineRef = request.engineRef ?? `stub-ref-${++nextRef}`;
      const handle: HarnessSession = {
        engineRef,
        async startTurn() {
          return { stopReason: "stop", errorMessage: null, unsettledToolCalls: [] };
        },
        async steer() {
          return { accepted: false, reason: "No active turn" };
        },
        async interrupt() {},
        async close() {
          closedRefs.push(engineRef);
        },
      };
      return handle;
    },
  };

  return { plugin, openRequests, closedRefs, missingRefs };
}

class StubGatewayClient extends ModelGatewayClient {
  private leasesIssued = 0;
  readonly replace = vi.fn(async (_lease: ModelLease, _models: Record<string, LitellmEntry>) => {});
  private onRelease?: () => void;

  constructor() {
    super(gatewayBaseUrl, gatewayBaseUrl);
  }

  override async lease(): Promise<ModelLease> {
    return { id: `lease-${++this.leasesIssued}`, token: "test-lease", url: gatewayBaseUrl };
  }

  override async release(): Promise<void> {
    this.onRelease?.();
    this.onRelease = undefined;
  }

  waitForNextRelease() {
    return new Promise<void>(resolve => { this.onRelease = resolve; });
  }
}

describe("SessionEngines lifecycle orchestration", () => {
  let root: string;
  let directories: OpenSessionSandbox["directories"];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "session-engines-test-"));
    directories = { state: join(root, "state"), workspace: join(root, "work"), skills: [] };
    await Promise.all([mkdir(directories.state), mkdir(directories.workspace)]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(root, { recursive: true });
  });

  function createHarnessFixture() {
    const id = randomUUID();
    const scope = { hostId: "host", domainId: "domain" };
    const agent = { providerId: "fixture", agentId: "assistant" };
    const actor = { domainId: scope.domainId, id: "user" };
    const session = { providerId: agent.providerId, sessionId: id };
    const parent = { session: { ...session, sessionId: "parent" }, runId: "parent-run" };
    const channel = {
      agent, actor, authority: { classNames: [], executionKind: "live" as const },
      requestedBy: null, root: { session, runId: "run" }, userRecipient: { session, actor },
    };
    const human = { sessionId: id, channel };
    const background = {
      sessionId: id, channel: { ...channel, root: parent, userRecipient: { session: parent.session, actor } },
    };
    const delegated = { ...background, channel: { ...background.channel, requestedBy: parent } };

    let activeRunId: string | null = null;
    const refs: string[] = [];
    const store = {
      session: async () => ({ workspaceId: null, latestRunId: "run", activeRunId }),
      sessionEngine: async () => ({ engineRef: refs.at(-1) ?? null }),
      saveEngineRef: async (_scope: unknown, _id: string, ref: string) => { refs.push(ref); },
    } as unknown as RuntimeStore;

    const harness = createStubHarness();
    const gateway = new StubGatewayClient();
    let sandboxStops = 0;

    const owner = new SessionEngines(
      store,
      root,
      gateway,
      new HarnessRegistry([harness.plugin]),
      async ({ callback }): Promise<OpenSessionSandbox> => ({
        directories,
        hostWorkspace: directories.workspace,
        hostState: directories.state,
        gatewayBaseUrl: gatewayBaseUrl + "/v1",
        callbackBaseUrl: `http://${callback.host}:${callback.port}`,
        spawn(): HarnessProcess {
          throw new Error("In-memory stub plugin does not spawn processes");
        },
        async stop() {
          sandboxStops += 1;
        },
      }),
      async (_scope, _id, operation) => operation(),
      {
        async sessionChannelCommand() {},
        async withBusinessCallback() {},
      },
      error => { throw error; },
    );

    const options = {
      config: resolvedModel(
        "public-model",
        "fixture",
        { apiBase: gatewayBaseUrl, apiKey: "host-only-key", provider: "custom_openai" },
        { type: "chat", connection: "fixture", model: "native-model" },
      ),
      plugin: owner.plugin("stub"),
      skills: [],
      tools: [],
      prompt: () => ({ system: "Use the test model." }),
      previousContext: async () => null,
      limits: codeLimitsSchema.parse({}),
      language: "en",
      engineTools: false,
      signal: new AbortController().signal,
    };

    return {
      id, scope, human, background, delegated, refs, harness, gateway, owner, options,
      setActiveRunId(next: string | null) { activeRunId = next; },
      sandboxStops: () => sandboxStops,
    };
  }

  it("refreshes the model lease in place and respawns only when launch model limits change", async () => {
    const { id, scope, harness, gateway, owner, options } = createHarnessFixture();
    try {
      const opened = await owner.open(scope, id, options);
      const refreshed = await owner.open(scope, id, {
        ...options,
        config: {
          ...options.config,
          extraHeaders: { "X-Model": "next" },
          reasoningPlan: { "openai-chat-completions": { kind: "standard", selected: "low", actual: "low", levels: ["low"] } },
          additionalRequestParameters: { stop: ["next"], reasoning_effort: null },
        },
      });
      expect(refreshed.handle).toBe(opened.handle);
      expect(refreshed.lease).toEqual(opened.lease);
      expect(gateway.replace).toHaveBeenCalledWith(opened.lease, {
        "public-model": expect.objectContaining({
          litellm_params: expect.objectContaining({ extra_headers: { "X-Model": "next" } }),
          model_info: expect.objectContaining({
            reasoning_plan: refreshed.leaseEntry.model_info.reasoning_plan,
            additional_request_parameters: { stop: ["next"], reasoning_effort: null },
          }),
        }),
      });

      const resized = await owner.open(scope, id, { ...options, config: { ...options.config, contextWindow: 4096 } });
      expect(resized.handle).not.toBe(opened.handle);
      expect(resized.handle.engineRef).toBe(opened.handle.engineRef);
      expect(resized.lease.id).not.toBe(opened.lease.id);
      expect(harness.closedRefs).toEqual([opened.handle.engineRef]);
    } finally {
      await owner.close();
    }
  });

  it("retains direct user sessions until idle expires and cancels the timer on admission", async () => {
    const { id, scope, human, gateway, owner, options } = createHarnessFixture();
    try {
      await owner.open(scope, id, options);
      const released = gateway.waitForNextRelease();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await owner.settled(scope, human, false);
      owner.admitted(scope, id);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(owner.needsOpen(scope, id)).toBe(false);

      await owner.settled(scope, human, false);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
      expect(owner.needsOpen(scope, id)).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      await released;
      expect(owner.needsOpen(scope, id)).toBe(true);
    } finally {
      vi.useRealTimers();
      await owner.close();
    }
  });

  it("releases background runs immediately when idle and delegated runs only after matching delivery", async () => {
    const { id, scope, background, delegated, owner, options, setActiveRunId } = createHarnessFixture();
    try {
      await owner.open(scope, id, options);
      await owner.settled(scope, background, true);
      expect(owner.needsOpen(scope, id)).toBe(false);
      await owner.settled(scope, background, false);
      expect(owner.needsOpen(scope, id)).toBe(true);

      await owner.open(scope, id, options);
      await owner.settled(scope, delegated, false);
      expect(owner.needsOpen(scope, id)).toBe(false);
      await owner.delivered(scope, id, "older-run", async () => false);
      await owner.delivered(scope, id, "run", async () => true);
      setActiveRunId("follow-up");
      await owner.delivered(scope, id, "run", async () => false);
      expect(owner.needsOpen(scope, id)).toBe(false);
      setActiveRunId(null);
      await owner.delivered(scope, id, "run", async () => false);
      expect(owner.needsOpen(scope, id)).toBe(true);
    } finally {
      await owner.close();
    }
  });

  it("rebuilds a session with previousContext when the plugin reports NativeSessionMissing", async () => {
    const { id, scope, refs, harness, owner, options, sandboxStops } = createHarnessFixture();
    try {
      const opened = await owner.open(scope, id, options);
      await owner.release(scope, id);
      harness.missingRefs.add(opened.handle.engineRef);
      const recovered: RuntimeMessage[] = [{ role: "user", content: "Recovered database context", timestamp: Date.now() }];

      const rebuilt = await owner.open(scope, id, {
        ...options,
        previousContext: async () => recovered,
      });
      expect(refs).toEqual([opened.handle.engineRef, rebuilt.handle.engineRef]);
      expect(rebuilt.handle.engineRef).not.toBe(opened.handle.engineRef);
      expect(owner.needsOpen(scope, id)).toBe(false);
      expect(harness.openRequests.map(request => ({
        engineRef: request.engineRef,
        previousContext: request.previousContext,
      }))).toEqual([
        { engineRef: null, previousContext: null },
        { engineRef: opened.handle.engineRef, previousContext: null },
        { engineRef: null, previousContext: recovered },
      ]);
      expect(sandboxStops()).toBe(2);
    } finally {
      await owner.close();
    }
  });
});
