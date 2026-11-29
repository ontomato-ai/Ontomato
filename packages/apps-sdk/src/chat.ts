import { createAssistantClient as createWorkbenchAssistantClient } from "@ontomato/workbench-ui/features/workbench/assistant-host";
import { contextTransport, type AppContext } from "./context";

/**
 * Access platform agents and their artifacts under the app reader's identity.
 * Panel AgentChat uses the registered session reads and operations for conversation content.
 */
export function createAssistantClient(context: AppContext) {
  const transport = contextTransport(context);
  // A result table can show more attachments than the frame bridge admits in flight.
  let vectorRead = Promise.resolve();
  return createWorkbenchAssistantClient((path, init) => {
    if (!path.startsWith("/data-query/")) return transport.request(path, init, "");
    const next = vectorRead.then(() => {
      init.signal?.throwIfAborted();
      return transport.request(path.slice("/data-query".length), init, "/data-query");
    });
    vectorRead = next.then(() => {}, () => {});
    return next;
  });
}
