import { z } from "zod";
import { generalConfigSaveEndpoints, type GeneralConfigKey } from "@ontomato/contracts/general-settings";
import { GENERAL_SETTINGS } from "@ontomato/contracts/platform-object-types";
import { panelFormSaveInputSchema, type PanelFormDescription, type PanelFormField } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import { AuthFailedError, BackendResponseError } from "../../utils/backend-client";
import { HttpError } from "../../utils/errors";
import { requireFormFieldNames } from "../../utils/form-field-names";
import { affected, ownerEnvelopeSchema, ownerPost, ownerWriteFailure, type DataQueryOperationHost } from "../product-panels/data-query-operations";
import { readViaJava } from "../product-panels/java-panel-reads";
import { defaultReadRegistration } from "../product-panels/registered-data-read";
import type { PanelOperationActor, PanelServerOperation, SinglePanelOperationOutcome } from "../product-panels/server-operations";

const key = "general";
const operation = `${GENERAL_SETTINGS}.save`;
export const generalSettingsSavePath = "/system-config/general";
const valuesSchema = z.object({
  knowledgeMaxResult: z.number().int(),
  dslCookerTimeoutSeconds: z.number().int(),
  lang: z.string(),
}).strict();
export const generalSettingsPatch = valuesSchema.partial();
const inputSchema = panelFormSaveInputSchema.omit({ revision: true }).strict().extend({ values: generalSettingsPatch });
const fields = valuesSchema.keyof().options;

type GeneralSaveProperties = {
  knowledgeMaxResult: { minimum: number; maximum: number };
  dslCookerTimeoutSeconds: { minimum: number; maximum: number };
  lang: { minLength: number };
};

async function readSettings({ owner, credentials }: PanelOperationActor) {
  const unavailable = (status: number) => new HttpError(status, "Unable to read general settings", "GENERAL_SETTINGS_UNAVAILABLE");
  const { results: [result] } = await readViaJava(owner, [{
    source: { kind: "direct" },
    call: { type: GENERAL_SETTINGS, name: "form", parameters: { primaryKey: key } },
  }], credentials).catch((error: unknown) => {
    if (error instanceof AuthFailedError || error instanceof BackendResponseError) throw unavailable(error.status);
    throw error;
  });
  if (result.status !== "ready")
    throw unavailable(result.status === "forbidden" ? 403 : result.status === "empty" ? 404 : 500);
  return result.payload as PanelFormDescription;
}

function submittedValues(input: unknown) {
  const { values, submittedFields } = inputSchema.parse(input);
  if (submittedFields === undefined) return values;
  return generalSettingsPatch.parse(Object.fromEntries(
    fields.filter(field => submittedFields.includes(`/${field}`)).map(field => [field, values[field]]),
  ));
}

export async function saveGeneralSettings(
  host: DataQueryOperationHost, actor: PanelOperationActor, changes: z.infer<typeof generalSettingsPatch>,
  returnValidationRefusal = false,
): Promise<SinglePanelOperationOutcome> {
  const { values, fields: formFields, save } = await readSettings(actor);
  const { knowledgeMaxResult, dslCookerTimeoutSeconds, lang } = save.bodySchema.properties as GeneralSaveProperties;
  const shape = valuesSchema.shape;
  const validation = valuesSchema.extend({
    knowledgeMaxResult: shape.knowledgeMaxResult.min(knowledgeMaxResult.minimum).max(knowledgeMaxResult.maximum),
    dslCookerTimeoutSeconds: shape.dslCookerTimeoutSeconds.min(dslCookerTimeoutSeconds.minimum).max(dslCookerTimeoutSeconds.maximum),
    lang: shape.lang.min(lang.minLength),
  }).partial().safeParse(changes);
  if (!validation.success) {
    if (!returnValidationRefusal) throw validation.error;
    const message = tForLocale(actor.credentials.locale, "panels.simplePages.invalidGeneral");
    return {
      kind: "refusal", code: "INVALID_GENERAL_SETTING", message,
      errors: fields
        .filter(field => validation.error.issues.some(issue => issue.path[0] === field))
        .map(field => ({ field: `/${field}`, code: field === "lang" ? "invalid_option" : "invalid_number", message })),
    };
  }
  const current = values as z.infer<typeof valuesSchema>;
  const titles = Object.fromEntries(formFields.map(field => [field.path, field.label]));
  const language = formFields.find(field => field.path === "/lang")!.control as Extract<PanelFormField["control"], { kind: "select" }>;
  if (changes.lang !== undefined && !language.options.some(option => option.value === changes.lang)) {
    const message = tForLocale(actor.credentials.locale, "panels.simplePages.invalidGeneral");
    return { kind: "refusal", code: "INVALID_GENERAL_SETTING", message, errors: [{ field: "/lang", code: "invalid_option", message }] };
  }
  const savedFields: Record<string, string | number> = {};
  const settingsAffected = affected(GENERAL_SETTINGS, key, [GENERAL_SETTINGS]);
  type Rejected = Extract<SinglePanelOperationOutcome, { kind: "refusal" | "failure" }>;
  function failed(field: typeof fields[number], outcome: Rejected): Rejected {
    const message = `${titles[`/${field}`]} — ${outcome.message}`;
    return {
      ...outcome, message,
      errors: [{ field: `/${field}`, code: "target_unavailable", message }],
      ...(Object.keys(savedFields).length > 0 && { savedFields, affected: settingsAffected }),
    };
  }
  for (const field of fields) {
    const value = changes[field];
    if (value === undefined || value === current[field]) continue;
    const javaField: GeneralConfigKey = field === "dslCookerTimeoutSeconds" ? "dslCookerTimeout" : field;
    const body = { [javaField]: field === "dslCookerTimeoutSeconds" ? changes.dslCookerTimeoutSeconds! * 1000 : value };
    try {
      const result = await ownerPost(host, generalConfigSaveEndpoints[javaField], body, ownerEnvelopeSchema);
      if (!result.success) return failed(field, ownerWriteFailure(result, "GENERAL_SETTINGS_SAVE_FAILED", "Unable to save general settings"));
    } catch (error) {
      if (error instanceof HttpError && (error.status === 401 || error.status === 403))
        return failed(field, { kind: "refusal", code: "FORBIDDEN", message: error.message });
      if (Object.keys(savedFields).length === 0) throw error;
      return failed(field, { kind: "failure", code: "GENERAL_SETTINGS_SAVE_UNCERTAIN", message: error instanceof Error ? error.message : String(error) });
    }
    savedFields[`/${field}`] = value;
  }
  return { kind: "success", data: { ...current, ...changes }, affected: settingsAffected };
}

export const generalSettingsOperations = [{
  handlerRef: operation, labelKey: "panels.simplePages.saveGeneral",
  kind: "form.save", effect: "write", batch: false,
  binding: { kind: "PlatformObjectType", id: GENERAL_SETTINGS }, targetType: GENERAL_SETTINGS,
  targetSchema: z.object({ kind: z.literal("object"), objectType: z.literal(GENERAL_SETTINGS), primaryKey: z.literal(key) }).strict(),
  inputSchema, resultSchema: valuesSchema,
  draftInput: submittedValues,

  execute: (host, _target, input) => saveGeneralSettings(host, host.executor, submittedValues(input), true),
}] satisfies readonly PanelServerOperation[];

export const generalSettingsDataReadRegistrations = [
  defaultReadRegistration(GENERAL_SETTINGS, "form", undefined, ({ params }) => requireFormFieldNames(params.values, "values")),
];
