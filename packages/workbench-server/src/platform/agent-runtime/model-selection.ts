import type { ModelSelection } from "@ontomato/contracts/model-settings";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { HttpError } from "../../utils/errors";

export const unavailableChatModelMessage = "The selected model does not exist in this domain";

export async function validateModelSelection(domainId: string, selection: ModelSelection) {
  if (selection.modelId === null) return;
  if (!await new RuntimeClient(domainId).checkChatModelSelection(selection.modelId))
    throw new HttpError(400, unavailableChatModelMessage, "INVALID_REQUEST");
}
