import { z } from "zod";
import { sandboxCapabilitySchema } from "@ontomato/contracts/data-adapters";
import { tForLocale } from "../../i18n";
import { ownerEnvelopeSchema, ownerPost, ownerWriteFailure } from "./data-query-operations";
import type { PanelOperationHost, SinglePanelOperationOutcome } from "./server-operations";

export const sandboxPermissionResultSchema = z.object({ sandboxCapability: sandboxCapabilitySchema }).strict();

export async function checkSandboxPermission(
  host: Pick<PanelOperationHost, "request" | "locale">, objectTypes: string[],
): Promise<SinglePanelOperationOutcome> {
  const envelope = await ownerPost(host, "/businessConfig/checkSandboxPermission", {}, ownerEnvelopeSchema);
  if (!envelope.success) {
    return ownerWriteFailure(envelope, "SANDBOX_CHECK_FAILED",
      tForLocale(host.locale, "panels.dataAdapters.sandbox.checkFailed"));
  }
  return {
    kind: "success",
    data: sandboxPermissionResultSchema.parse(envelope.data),
    affected: { objects: [], objectTypes },
  };
}
