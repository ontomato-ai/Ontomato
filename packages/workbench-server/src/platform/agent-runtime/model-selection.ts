import type { ModelSelection } from "@ontomato/contracts/model-settings";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { HttpError } from "../../utils/errors";

export const unavailableChatModelMessage = "The selected model does not exist in this domain";
export const unavailableReasoningMessage = "The selected model does not support this reasoning level";
export const followLevelMessage = "Following the domain default takes its reasoning level too; choose a model to set a level";

/** Following the domain default with no level of its own leaves nothing for the runtime to check. */
export function checksModelSelection({ modelId, reasoningLevel }: ModelSelection) {
  return modelId !== null || reasoningLevel !== undefined;
}

export async function validateModelSelection(domainId: string, selection: ModelSelection) {
  if (!checksModelSelection(selection)) return;
  const [checked] = await new RuntimeClient(domainId).checkChatModelSelections([selection]);
  if (!checked!.modelAllowed) throw new HttpError(400, unavailableChatModelMessage, "INVALID_REQUEST");
  if (!checked!.reasoningAllowed)
    throw new HttpError(400, selection.modelId === null ? followLevelMessage : unavailableReasoningMessage, "INVALID_REQUEST");
}
