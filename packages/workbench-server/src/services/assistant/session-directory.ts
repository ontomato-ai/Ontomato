import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { assistantStore, type AssistantOwner } from "./store";

export type SessionListOptions = Parameters<typeof assistantStore.listSessions>[1];

function readSessionStatuses(owner: AssistantOwner, ids: string[]) {
  return ids.length
    ? new RuntimeClient(owner.domainId, undefined, owner.userId).sessionStatuses(ids)
    : [];
}

/** Select the owner's page before reading its run facts in the same order. */
export async function readOwnedSessionDirectoryPage(
  owner: AssistantOwner,
  { limit, paginate, ...filters }: SessionListOptions & { limit: number; paginate: boolean },
) {
  const found = await assistantStore.listSessions(owner, { ...filters, limit: limit + Number(paginate) });
  const selected = found.slice(0, limit);
  const statuses = await readSessionStatuses(owner, selected.map(session => session.id));
  const last = selected.at(-1);
  return {
    items: selected.map((session, index) => ({ session, latestRun: statuses[index]!.latestRun })),
    next: found.length > limit && last ? { updatedAt: last.cursorUpdatedAt, id: last.id } : null,
  };
}

export async function readOwnedSessionDirectoryRecord(owner: AssistantOwner, sessionId: string) {
  const session = await assistantStore.session(sessionId, owner);
  const [status] = await readSessionStatuses(owner, [session.id]);
  return { session, latestRun: status!.latestRun };
}
