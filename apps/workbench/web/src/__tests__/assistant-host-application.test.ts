import { expect, it, vi } from "vitest";
import type { PageSkillContext } from "@ontomato/contracts/page-context";
import { createAssistantClient } from "@ontomato/workbench-ui/features/workbench/assistant-host";

/*
 * The native conversation area belongs to the agents application, while a page opened beside it keeps its own entrance.
 * What this rules out: the host application overwriting the page entrance's applicationId, so the entrance lookup 404s
 * after a page question jumps into the conversation.
 */
const page: PageSkillContext = {
  applicationId: "browser",
  entryKey: "browser-data",
  pageKey: "browser-data",
  useId: "browser-data",
  panelId: "builtin-product-data-browser",
  path: "/browser/data",
  memberPath: [],
};

it("keeps a beside page's entrance application while the native host list names the agents application", async () => {
  const paths: string[] = [];
  const request = vi.fn(async (path: string) => {
    paths.push(path);
    return Response.json({ agents: [] });
  });
  const client = createAssistantClient(request, { applicationId: "agents" });

  await client.listPageAgents(page);
  await client.listAgents();

  const pageRequest = new URL(paths[0]!, "https://workbench.test");
  expect(pageRequest.pathname).toBe("/assistant/agents");
  expect(pageRequest.searchParams.get("applicationId")).toBe("browser");
  expect(pageRequest.searchParams.get("entryKey")).toBe("browser-data");
  expect(pageRequest.searchParams.get("pageKey")).toBe("browser-data");

  const listRequest = new URL(paths[1]!, "https://workbench.test");
  expect(listRequest.pathname).toBe("/assistant/agents");
  expect(listRequest.searchParams.get("applicationId")).toBe("agents");
  expect(listRequest.searchParams.get("pageKey")).toBeNull();
});
