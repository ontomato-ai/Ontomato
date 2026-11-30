import { z } from "zod";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-types";
import { modelSelectionSchema } from "@ontomato/contracts/model-settings";
import { panelFormOptionSchema } from "@ontomato/contracts/form-fields";
import type { PanelFormField } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import { cachedZodToRuntimeJsonSchema } from "../../utils/zod-json-schema";
import { readViaJava } from "../product-panels/java-panel-reads";
import type { AssistantOwner } from "./store";

export const modelSelectionWrite = z.object({ modelSelection: modelSelectionSchema }).strict();
export const systemFormValues = modelSelectionWrite.extend({ name: z.string().optional(), description: z.string().optional() });

/**
 * The model and reasoning level choices the model settings owner offers an agent form for the selection it holds, each
 * option's value a selection; the warning reports a held selection no longer offered.
 */
export const modelChoicesSchema = z.object({
  options: z.array(panelFormOptionSchema),
  warning: z.string().min(1).optional(),
}).strict();
export type ModelChoices = z.infer<typeof modelChoicesSchema>;

export const formJsonSchema = (schema: z.ZodTypeAny) => cachedZodToRuntimeJsonSchema(schema, { effectStrategy: "input" });

/** The agent's chat model and reasoning level, chosen as one value: a model first, then one of its levels. */
export const modelSelectionField = (choices: ModelChoices, locale?: string): PanelFormField => ({
  path: "/modelSelection",
  label: tForLocale(locale, "panels.agentForm.modelSelection"),
  ...(choices.warning && { warning: choices.warning }),
  valueSchema: formJsonSchema(modelSelectionSchema),
  required: false, readOnly: false, defaultValue: { modelId: null },
  control: { kind: "select", presentation: "cascade", options: choices.options },
});

/** The model settings owner's choices for the selection an agent definition form holds. */
export async function readModelChoices(
  { userId, domainId }: AssistantOwner, credentials: AssistantCredentials, modelSelection: unknown,
): Promise<ModelChoices> {
  const { results: [result] } = await readViaJava({ userId, domainId }, [{
    source: { kind: "direct" },
    call: { type: AGENT_DEFINITION, name: "modelChoices", parameters: { modelSelection: modelSelection as RuntimeJsonValue } },
  }], credentials);
  if (result?.status !== "ready")
    throw new HttpError(502, "The model settings owner did not return the model choices", "DEPENDENCY_UNAVAILABLE");
  return modelChoicesSchema.parse(result.payload);
}
