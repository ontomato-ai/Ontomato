import { afterEach, expect, it, vi } from "vitest";

const { startAgentRuntime } = await import("../../../../apps/agent-runtime/src/application.js");
const { databaseUrl } = await import("../../../../apps/agent-runtime/src/database.js");

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each(["AGENT_RUNTIME_HOSTS"])(
  "does not quote private config when %s contains invalid JSON",
  async (name) => {
    vi.stubEnv(name, "SENSITIVE");

    let caught: unknown;
    try {
      await startAgentRuntime(() => {
        throw new Error("Unexpected sandbox initialization");
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error("Expected startAgentRuntime to reject with an Error");
    }
    expect(caught.message).toContain(`Invalid JSON in ${name}`);
    expect(caught.message).not.toContain("SENSITIVE");
    expect(caught.stack).toEqual(expect.any(String));
    expect(caught.stack).not.toContain("SENSITIVE");
  },
);

it("encodes deployment PostgreSQL credentials without making Compose construct a URI", () => {
  const url = new URL(databaseUrl({
    POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: "5432",
    POSTGRES_USER: "user%40", POSTGRES_PASSWORD: "pass%:@/ #?",
    AGENT_RUNTIME_DATABASE: "runtime-db",
  }));
  expect(decodeURIComponent(url.username)).toBe("user%40");
  expect(decodeURIComponent(url.password)).toBe("pass%:@/ #?");
  expect(url.pathname).toBe("/runtime-db");
});
