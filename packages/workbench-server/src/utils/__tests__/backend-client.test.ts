import { withServiceLogContext } from "@ontomato/service-logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureI18n } from "../../i18n";
import { appTextEn } from "../../i18n/app-text-en";
import { en, enLocaleMeta } from "../../i18n/locales/en";
import {
  AuthFailedError,
  BackendResponseError,
  BackendUnavailableError,
  backendGet,
  checkBackendResponse,
  getCircuitStatus,
} from "../../utils/backend-client";
import { extractJson, truncateText } from "../../utils/prompt-context";
import { HttpError } from "../errors";
configureI18n({ defaultLocale: "en", languageSwitchEnabled: false, appTextLocale: "en", packs: { en: { messages: { ...en, ...appTextEn }, ...enLocaleMeta } } });

const loggerMocks = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock("../../logging/logger", () => ({ createLogger: () => loggerMocks }));

function fakeResponse(status: number, body: string | null): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "x-trace": "t5c" }),
    text: async () => {
      if (body === null) throw new Error("body gone");
      return body;
    },
  } as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("backend HTTP failures and recovery", () => {
  it("distinguishes authentication from permission refusal and preserves HTTP details", async () => {
    const auth = await checkBackendResponse(fakeResponse(401, "gone")).then(
      () => null,
      (error: unknown) => error
    );
    expect(auth).toBeInstanceOf(AuthFailedError);

    expect((auth as AuthFailedError).status).toBe(401);
    expect((auth as AuthFailedError).detail).toBe("gone");
    expect((auth as AuthFailedError).headers?.get("x-trace")).toBe("t5c");

    const unreadable = await checkBackendResponse(fakeResponse(403, null)).then(
      () => null,
      (error: unknown) => error
    );
    expect(unreadable).toBeInstanceOf(BackendResponseError);
    expect(unreadable).not.toBeInstanceOf(AuthFailedError);
    expect(unreadable).toMatchObject({ status: 403, code: "FORBIDDEN" });

    expect((unreadable as BackendResponseError).detail).toBe("");

    const http = await checkBackendResponse(fakeResponse(404, "gone")).then(
      () => null,
      (error: unknown) => error
    );
    expect(http).toBeInstanceOf(BackendResponseError);

    expect((http as BackendResponseError).status).toBe(404);
    expect((http as BackendResponseError).detail).toBe("gone");
    expect((http as BackendResponseError).headers?.get("x-trace")).toBe("t5c");
  });

  it.each([false, true])("preserves a Java permission refusal before buffered/stream consumption (%s)", async (stream) => {
    const message = "Operation permission is required: /dashboard/getConditionsFromDsls";
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ success: false, code: 403, message }), { status: 403 }));
    vi.stubGlobal("fetch", fetchSpy);
    const error = await backendGet(`permission-${stream}`, "http://engine/denied", { stream, retries: 3 } as Parameters<typeof backendGet>[2]).catch(error => error);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toBeInstanceOf(BackendResponseError);
    expect(error).toMatchObject({ status: 403, code: "FORBIDDEN", message });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getCircuitStatus(`permission-${stream}`).consecutiveFailures).toBe(0);
  });

  it("keeps an owner's whole refusal by default, so a caller can read the fields it names", async () => {
    const reason = "Entry 'entry-two' default agent '869d0f4e-9cc1-4176-9d12-496e1f0ad7cf' is disabled.";
    const body = JSON.stringify({ message: reason, code: "PAGE_DEFAULT_AGENT_UNAVAILABLE",
      errors: [{ field: "/values/panelUses/1/defaultAgent", code: "target_unavailable", message: reason }] });
    expect(body.length).toBeGreaterThan(200);
    const error = await checkBackendResponse(fakeResponse(409, body)).catch(error => error);
    expect(error).toBeInstanceOf(BackendResponseError);
    expect(error.detail).toBe(body);
  });

  it("parses the complete error envelope before limiting the retained raw detail", async () => {
    const message = "Permission refused: " + "resource ".repeat(50);
    const error = await checkBackendResponse(fakeResponse(403, JSON.stringify({ error: { code: "RESOURCE_FORBIDDEN", message } })), 20).catch(error => error);
    expect(error).toMatchObject({ status: 403, code: "RESOURCE_FORBIDDEN", message });
    expect(error.detail).toHaveLength(20);
    const expired = await checkBackendResponse(fakeResponse(401, JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "Credential expired" } }))).catch(error => error);
    expect(expired).toBeInstanceOf(AuthFailedError);
    expect(expired).toBeInstanceOf(HttpError);
    expect(expired).toMatchObject({ status: 401, code: "UNAUTHENTICATED", message: "Credential expired" });
  });

  it("sends one explicit run header regardless of the logging context's header casing", async () => {
    const fetchSpy = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async () => fakeResponse(200, "ok"));
    vi.stubGlobal("fetch", fetchSpy);

    await withServiceLogContext({ runId: "parent-run" }, () =>
      backendGet("explicit-retrieval-run", "http://engine/retrieval", {
        headers: { "X-Ontomato-Run-Id": "retrieval-run" },
      }));

    const headers = new Headers(fetchSpy.mock.calls[0][1]?.headers);
    expect(headers.get("x-ontomato-run-id")).toBe("retrieval-run");
  });

  it("reports cancellation before any network use", async () => {
    const fetchSpy = vi.fn(async () => fakeResponse(200, "ok"));
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();
    controller.abort();
    const cancelled = await backendGet("t5c-cancel", "http://127.0.0.1:9/x", {
      signal: controller.signal,
      retries: 1,
    }).then(
      () => null,
      (error: unknown) => error as Error
    );

    expect(cancelled).toBeInstanceOf(Error);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("backs off, records, and recovers the circuit on a fake endpoint", async () => {
    const endpoint = "t5c-circuit";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fake-net-down");
      })
    );
    const failed = await backendGet(endpoint, "http://127.0.0.1:9/x", {
      retries: 2,
      timeoutMs: 5000,
    }).then(
      () => null,
      (error: unknown) => error
    );
    expect(failed).toBeInstanceOf(BackendUnavailableError);

    expect((failed as BackendUnavailableError).cause).toBeInstanceOf(Error);

    expect(getCircuitStatus(endpoint).consecutiveFailures).toBe(1);

    for (let i = 0;i < 4;i += 1) {
      await backendGet(endpoint, "http://127.0.0.1:9/x", { retries: 1, timeoutMs: 5000 }).then(
        () => null,
        () => null
      );
    }
    expect(getCircuitStatus(endpoint).isOpen).toBe(true);

    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      vi.stubGlobal("fetch", vi.fn(async () => fakeResponse(200, "ok")));
      const recovered = await backendGet(endpoint, "http://127.0.0.1:9/x", {
        retries: 1,
        timeoutMs: 5000,
      });
      expect((recovered as { status: number }).status).toBe(200);
      expect(getCircuitStatus(endpoint).isOpen).toBe(false);
    } finally {
      now.mockRestore();
    }
  });


  function appendRead(position?: string) {
    return {
      source: { kind: "registered" as const, applicationId: "app", useId: "use" },
      registration: { panelId: "panel", framePanelId: null, inputs: {} }, uses: [],
      call: {
        type: "example:BackendAppend", name: "tail", parameters: {}, action: "append" as const,
        ...(position === undefined ? {} : { position }),
      },
    };
  }

  const appendViewer = { userId: "reader", domainId: "tenant" };

  function panelReadAnswer(results: unknown[]) {
    return new Response(JSON.stringify({ viewer: appendViewer, results }), { status: 200 });
  }

  it("omits routine completion logs for successful positioned append continuations across cycles", async () => {
    vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "reader-fixture");
    vi.stubGlobal("fetch", vi.fn(async () => panelReadAnswer([
      { status: "ready", items: [], next: "Q", readAfterMs: 0 },
    ])));
    const { readViaJava } = await import("../../services/product-panels/java-panel-reads");

    await readViaJava(appendViewer, [appendRead("P")], { token: "token" }, { validAppendItems: () => true });
    await readViaJava(appendViewer, [appendRead("Q")], { token: "token" }, { validAppendItems: () => true });

    expect(loggerMocks.info.mock.calls.filter(([message]) => message === "ontology call completed")).toEqual([]);
  });

  it.each([
    ["first append without a position", [appendRead()], [{ status: "ready", items: [], next: "Q" }]],
    ["a mixed batch", [appendRead("P"), {
      ...appendRead("P"),
      call: { type: "example:BackendAppend", name: "tail", parameters: {} },
    }], [
      { status: "ready", items: [], next: "Q" },
      { status: "ready", payload: [] },
    ]],
    ["an HTTP success with a refused item", [appendRead("P")], [{ status: "forbidden", error: "Append access denied" }]],
    ["an HTTP success without next", [appendRead("P")], [{ status: "ready", items: [], readAfterMs: 0 }]],
    ["an HTTP success without a read rhythm", [appendRead("P")], [{ status: "ready", items: [], next: "Q" }]],
    ["an HTTP success whose empty batch claims a gap", [appendRead("P")], [{ status: "ready", items: [], next: "Q", gap: true, readAfterMs: 0 }]],
  ])("keeps the completion log for %s", async (_name, reads, results) => {
    vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "reader-fixture");
    vi.stubGlobal("fetch", vi.fn(async () => panelReadAnswer(results)));
    const { readViaJava } = await import("../../services/product-panels/java-panel-reads");

    await readViaJava(appendViewer, reads, { token: "token" });

    expect(loggerMocks.info).toHaveBeenCalledWith("ontology call completed",
      expect.objectContaining({ outcome: "success" }));
  });

  it("keeps the completion log when an append item fails its declared result shape", async () => {
    vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "reader-fixture");
    vi.stubGlobal("fetch", vi.fn(async () => panelReadAnswer([
      { status: "ready", items: [{ message: 1 }], next: "Q", position: "P", readAfterMs: 0 },
    ])));
    const { readViaJava } = await import("../../services/product-panels/java-panel-reads");

    await readViaJava(appendViewer, [appendRead("P")], { token: "token" }, { validAppendItems: () => false });

    expect(loggerMocks.info).toHaveBeenCalledWith("ontology call completed",
      expect.objectContaining({ outcome: "success" }));
  });

  it("keeps the completion log for a controlled HTTP failure", async () => {
    vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "reader-fixture");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("owner unavailable", { status: 503 })));
    const { readViaJava } = await import("../../services/product-panels/java-panel-reads");

    await expect(readViaJava(appendViewer, [appendRead("P")], { token: "token" })).rejects.toBeInstanceOf(Error);
    expect(loggerMocks.info).toHaveBeenCalledWith("ontology call completed",
      expect.objectContaining({ outcome: "failure" }));
  });

  it("preserves short content and rejects missing JSON", async () => {

    expect(truncateText("short", 60)).toBe("short");

    expect(extractJson('```json\n{"marker": 1}\n```', "marker")).toBe('{"marker": 1}');
    const missing = (() => {
      try {
        extractJson("no json here", "marker");
        return null;
      } catch (error) {
        return error as Error;
      }
    })();
    expect(missing).toBeInstanceOf(Error);

  });

});
