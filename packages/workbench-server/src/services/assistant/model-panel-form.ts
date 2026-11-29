import { z } from "zod";
import { modelNameSchema } from "@ontomato/contracts/model-settings";
import { MODEL_OPTION } from "@ontomato/contracts/platform-object-types";
import type { PanelFormField } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import { cachedZodToRuntimeJsonSchema } from "../../utils/zod-json-schema";

export const modelPanelValues = z.object({ modelId: modelNameSchema.nullable() }).strict();
export const modelSelectionWrite = z.object({ modelSelection: modelPanelValues }).strict();
export const systemFormValues = modelSelectionWrite.extend({ name: z.string().optional(), description: z.string().optional() });

export const formJsonSchema = (schema: z.ZodTypeAny) => cachedZodToRuntimeJsonSchema(schema, { effectStrategy: "input" });
export const modelPanelField = (locale?: string, meta?: { label?: string; help?: string; warning?: string }): PanelFormField => ({
  path: "/modelSelection/modelId",
  label: meta?.label ?? tForLocale(locale, "panels.agentForm.modelSelection"),
  ...(meta?.help ? { help: meta.help } : {}),
  ...(meta?.warning ? { warning: meta.warning } : {}),
  valueSchema: formJsonSchema(modelPanelValues.shape.modelId),
  required: false, readOnly: false, defaultValue: null,
  control: { kind: "reference", objectType: MODEL_OPTION, multiple: false },
});
