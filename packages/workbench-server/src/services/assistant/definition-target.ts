import { z } from "zod";
import { HttpError } from "../../utils/errors";

const agentId = z.string().uuid();
export function validateAgentDefinitionId(primaryKey: string) {
  if (!agentId.safeParse(primaryKey).success)
    throw new HttpError(400, "Invalid agent definition target", "INVALID_REQUEST");
}
