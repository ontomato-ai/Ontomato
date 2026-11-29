import { z } from "zod";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { GENERAL_SETTINGS } from "@ontomato/contracts/platform-object-types";
import { panelFormDescriptionSchema, panelFormSaveInputSchema, panelFormValuesSchema } from "@ontomato/contracts/panel-projection";
import { HttpError } from "../../utils/errors";
import { cachedZodToRuntimeJsonSchema } from "../../utils/zod-json-schema";
import { affected, ownerEnvelopeSchema, ownerPost, ownerWriteFailure, type DataQueryOperationHost } from "../product-panels/data-query-operations";
import { readyPayload } from "../product-panels/registered-data-read";
import type { PanelServerOperation, SinglePanelOperationOutcome } from "../product-panels/server-operations";

const key = "general";
export const generalSettingsSavePath = "/system-config/general";
const inputSchema = panelFormSaveInputSchema.omit({ revision: true }).strict();
const ownerSaveSchema = ownerEnvelopeSchema.extend({ status: z.number().optional() });

export async function saveGeneralSettings(
  host: DataQueryOperationHost,
  input: { values?: unknown; submittedFields?: readonly string[] },
  direct = false,
): Promise<SinglePanelOperationOutcome> {
  const result = await ownerPost(host, "/businessConfig/saveGeneral", input, ownerSaveSchema);
  if (!result.success) {
    const outcome = ownerWriteFailure(result, "GENERAL_SETTINGS_SAVE_FAILED", "Unable to save general settings");
    if (direct && result.status === 400)
      throw new HttpError(400, "Invalid request", "INVALID_REQUEST", outcome.errors);
    return outcome;
  }
  return {
    kind: "success", data: panelFormValuesSchema.parse(result.data),
    affected: affected(GENERAL_SETTINGS, key, [GENERAL_SETTINGS]),
  };
}

export const generalSettingsOperations = [{
  handlerRef: `${GENERAL_SETTINGS}.save`, labelKey: "panels.simplePages.saveGeneral",
  kind: "form.save", effect: "write", batch: false,
  binding: { kind: "PlatformObjectType", id: GENERAL_SETTINGS }, targetType: GENERAL_SETTINGS,
  targetSchema: z.object({ kind: z.literal("object"), objectType: z.literal(GENERAL_SETTINGS), primaryKey: z.literal(key) }).strict(),
  inputSchema, resultSchema: panelFormValuesSchema,
  inputForm: {
    reads: [{ call: { type: GENERAL_SETTINGS, name: "form", parameters: { primaryKey: key } } }],
    schema(results) {
      const { save } = panelFormDescriptionSchema.parse(readyPayload(results[0]!).payload);
      const input = cachedZodToRuntimeJsonSchema(inputSchema, { effectStrategy: "input" });
      return { ...input, properties: { ...(input.properties as Record<string, RuntimeJsonValue>), values: save.bodySchema } };
    },
  },
  draftInput: input => inputSchema.parse(input).values,
  execute: (host, _target, input) => saveGeneralSettings(host, inputSchema.parse(input)),
}] satisfies readonly PanelServerOperation[];
