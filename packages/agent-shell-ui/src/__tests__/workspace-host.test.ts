import { expect, it, vi } from "vitest";
import { createAgentHostClient } from "../host";

it("resolves workspace scope only when creating a conversation and leaves the agent history unscoped", async () => {
  const workspaceIdForAgent = vi.fn((agentId: string) => agentId === "builder" ? "workspace-a" : undefined);
  const request = vi.fn(async () => new Response(JSON.stringify({ sessions: [], nextCursor: null, session: { id: "new" } })));
  const client = createAgentHostClient({ request, workspaceIdForAgent });
  await client.listSessions("builder", null);
  expect(workspaceIdForAgent).not.toHaveBeenCalled();
  expect(request).toHaveBeenLastCalledWith("/sessions?agentId=builder", expect.anything());

  await client.createSession("builder");
  expect(request).toHaveBeenLastCalledWith("/sessions", expect.objectContaining({ method: "POST", body: JSON.stringify({ agentId: "builder", workspaceId: "workspace-a" }) }));
  await client.createSession("analyst");
  expect(request).toHaveBeenLastCalledWith("/sessions", expect.objectContaining({ method: "POST", body: JSON.stringify({ agentId: "analyst" }) }));
});


it("lists only conversations owned by the host application", async () => {
  const sessions = [
    { id: "same", agentId: "agent", applicationId: "operations", title: "Same", createdAt: "", updatedAt: "", latestRun: null },
    { id: "other", agentId: "agent", applicationId: "agents", title: "Other", createdAt: "", updatedAt: "", latestRun: null },
  ];
  const request = vi.fn(async () => new Response(JSON.stringify({ sessions, nextCursor: null })));
  const client = createAgentHostClient({ request, applicationId: "operations" });

  await expect(client.listSessions("agent", null)).resolves.toMatchObject({ sessions: [{ id: "same" }] });
});
