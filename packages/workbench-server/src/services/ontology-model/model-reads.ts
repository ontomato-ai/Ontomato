import { readViaJava } from "../product-panels/java-panel-reads";
import { runtimeJsonObjectSchema } from "@ontomato/contracts/agent-runtime-values";
import { defaultRegisteredJavaCall, readyPayload, renderReadPayload, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { z } from "zod";
import type { PanelFormTarget } from "@ontomato/contracts/panel-manifest";
import {
  panelFormDescriptionSchema,
  panelFormRequestSchema,
  type PanelFormDescription,
  type PanelFormRequest,
  type PanelFormValues,
  panelOptionListSchema,
  panelRecordListSchema,
  panelRecordSchema,
  type PanelOptionList,
  type PanelRecord,
  type PanelRecordQuery,
} from "@ontomato/contracts/panel-projection";
import { panelOwnerOperationDescriptorSchema } from "@ontomato/contracts/panel-operations";
import {
  ATTRIBUTE,
  DELETE_ATTRIBUTE,
  DELETE_OBJECT_TYPE,
  DELETE_RELATIONSHIP,
  OBJECT_TYPE,
  RELATIONSHIP,
  SET_PRIMARY_KEY,
} from "@ontomato/contracts/platform-object-types";
import { config } from "../../config/application";
import { tForLocale } from "../../i18n";
import { cachedZodToJsonSchema } from "../../utils/zod-json-schema";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { BackendResponseError, backendGet, backendPost, buildBackendHeaders } from "../../utils/backend-client";
import { HttpError } from "../../utils/errors";

import type { ProductOwner } from "../product-governance/service-authentication";
import type { PanelWriteServerOperation } from "../product-panels/server-operations";
import {
  attributeViewSchema,
  fieldLabelsSchema,
  modelErrorSchema,
  objectTypeViewSchema,
  type AttributeView,
  type FieldLabels,
} from "./model-views";
import { attributeFactsOf, ontologyModelServerOperations } from "./model-operations";

/** Java's form endpoints return fields, values and save metadata without an errors array. */
const modelFormSchema = panelFormDescriptionSchema.omit({ errors: true });

export interface OntologyModelListParams {
  /** The owning class for attributes, or either end's class for relationships; object types ignore this filter. */
  className?: string;
}

export interface OntologyModelFormParams {
  values?: PanelFormValues;
  changedField?: string | null;
}

/** The label key of each action operation the ontology model registers; the rest of its description is the operation's own. */
const actionLabels = {
  [DELETE_OBJECT_TYPE]: "panels.ontologyModel.operations.deleteObjectType",
  [DELETE_ATTRIBUTE]: "panels.ontologyModel.operations.deleteAttribute",
  [DELETE_RELATIONSHIP]: "panels.ontologyModel.operations.deleteRelationship",
  [SET_PRIMARY_KEY]: "panels.ontologyModel.operations.setPrimaryKey",
} as const;
export type OntologyModelAction = keyof typeof actionLabels;

type ModelActionOperation = Extract<PanelWriteServerOperation, { kind: "action" }>;
const modelOperations: readonly PanelWriteServerOperation[] = ontologyModelServerOperations;
type PanelOwnerOperationDescriptor = z.infer<typeof panelOwnerOperationDescriptorSchema>;

export interface OntologyModelReadAdapter {
  list(typeId: string, params?: OntologyModelListParams): Promise<PanelRecord[]>;
  count(typeId: string): Promise<PanelRecordQuery>;
  record(typeId: typeof OBJECT_TYPE, primaryKey: string): Promise<PanelRecord>;
  form(typeId: typeof OBJECT_TYPE, primaryKey: string, params?: OntologyModelFormParams): Promise<PanelFormDescription>;
  inlineForm(typeId: typeof OBJECT_TYPE, primaryKey: string, params?: OntologyModelFormParams): Promise<PanelFormDescription>;
  createForm(typeId: typeof OBJECT_TYPE, params?: OntologyModelFormParams): Promise<PanelFormDescription>;
  /** The `<operation>.describe` read: the action as the coordinator dispatches it, labelled in the viewer's language. */
  describe(operation: OntologyModelAction): PanelOwnerOperationDescriptor;
  /** `platform:ObjectType.options`: every class as a choice whose value is its class name. */
  objectTypeOptions(): Promise<PanelOptionList>;
  objectTypeNames(): Promise<string[]>;
  /** `platform:ObjectType.resolve`: the chosen class names back as choices; a class that no longer exists stays, marked unavailable. */
  resolveObjectTypes(values: readonly unknown[]): Promise<PanelOptionList>;
}

function objectTypeLabel(view: z.infer<typeof objectTypeViewSchema>) {
  return view.showName || view.className;
}

export function presentObjectTypeLabel(payload: unknown): string {
  return objectTypeLabel(objectTypeViewSchema.parse(payload));
}

function attributeRecord(view: AttributeView, classLabels: ReadonlyMap<string, string>): Omit<PanelRecord, "fieldLabels"> {
  const ownerLabel = classLabels.get(view.className) ?? view.className;
  return {
    primaryKey: JSON.stringify([view.className, view.name]),
    label: view.showName || view.name,
    fields: {
      className: view.className,
      classNameLabel: ownerLabel,
      ...(view.className && {
        ownerObject: { kind: "reference" as const, className: OBJECT_TYPE, primaryKey: view.className, label: ownerLabel },
      }),
      name: view.name,
      type: view.type,
      attrDesc: view.attrDesc,
      enable: String(view.enable),
      businessKey: String(view.businessKey),
      primaryKey: String(view.primaryKey),
    },
    tones: {
      primaryKey: view.primaryKey ? "success" : "default",
      businessKey: view.businessKey ? "info" : "default",
      enable: view.enable ? "success" : "warning",
    },
    outputs: { isPrimaryKey: view.primaryKey, className: view.className },
  };
}

/** Labels the fields a record has; derived summary fields have no owner label and stay unlabelled. */
function labelled(record: Omit<PanelRecord, "fieldLabels">, labels: Record<string, string>): PanelRecord {
  const fieldLabels = Object.fromEntries(Object.entries(labels).filter(([key]) => key in record.fields));
  // Reference and display-label fields share the owner's labels for the corresponding class fields.
  if ("ownerObject" in record.fields && labels.className) fieldLabels.ownerObject = labels.className;
  if ("classNameLabel" in record.fields && labels.className) fieldLabels.classNameLabel = labels.className;
  return { ...record, fieldLabels };
}

const attributeListFacts = z.object({
  views: z.array(attributeViewSchema),
  fieldLabels: z.record(z.string()),
  classLabels: z.record(z.string()),
});

function presentAttributeList(payload: unknown) {
  const { views, fieldLabels, classLabels } = attributeListFacts.parse(payload);
  const labels = new Map(Object.entries(classLabels));
  return views.map(view => labelled(attributeRecord(view, labels), fieldLabels));
}

interface ModelReads {
  list(params?: OntologyModelListParams): Promise<PanelRecord[]>;
  count(): Promise<PanelRecordQuery>;
  record(primaryKey: string): Promise<PanelRecord>;
  form(primaryKey: string, params?: OntologyModelFormParams): Promise<PanelFormDescription>;
  inlineForm(primaryKey: string, params?: OntologyModelFormParams): Promise<PanelFormDescription>;
  createForm(params?: OntologyModelFormParams): Promise<PanelFormDescription>;
}

/**
 * Reads of the ontology model (`platform:ObjectType`, `platform:Attribute`, `platform:Relationship`) for panel
 * projections, running against the Java owner with the viewer's credentials and locale.
 */
export function createOntologyModelReadAdapter(
  owner: ProductOwner,
  viewer: AssistantCredentials,
  _callerUserName?: string,
): OntologyModelReadAdapter {
  const base = config.dataQuery.baseUrl.replace(/\/$/, "");
  const options = { headers: buildBackendHeaders(viewer.token, undefined, viewer.locale, viewer.apiKey, viewer.headers) };
  // A checked draft's 422 carries every field's reason; the default 200-char error clip would truncate it.
  const formOptions = { ...options, errorDetailLimit: 16384 };

  async function ownerGet<T>(endpoint: string, schema: z.ZodType<T>, path: string): Promise<T> {
    const response = await backendGet(endpoint, `${base}${path}`, options);
    return schema.parse(JSON.parse(response.text));
  }

  async function ownerForm(path: string, request: PanelFormRequest) {
    const response = await backendPost(
      "ontology-model-form",
      `${base}${path}`,
      panelFormRequestSchema.parse(request),
      formOptions,
    );
    return modelFormSchema.parse(JSON.parse(response.text));
  }

  /** Reads the owner's field labels in the viewer's language for this call, under the same permission as the lists. */
  async function labelsOf(type: keyof FieldLabels) {
    return (await ownerGet("ontology-model-field-labels", fieldLabelsSchema, "/ontology/model/field-labels"))[type];
  }

  function refusedFields(error: unknown) {
    if (!(error instanceof BackendResponseError) || error.status !== 422) return null;
    const { error: refused } = modelErrorSchema.parse(JSON.parse(error.detail));
    return refused.code === "FIELD_VALIDATION_FAILED" ? refused.fields ?? [] : null;
  }

  async function describeForm(
    formPath: string,
    target: PanelFormTarget,
    { values, changedField }: OntologyModelFormParams = {},
  ): Promise<PanelFormDescription> {
    const field = changedField ?? null;
    if (values === undefined || field !== null) {
      const answer = await ownerForm(formPath, {
        target,
        ...(values !== undefined && { values }),
        changedField: field,
      });
      return { ...answer, errors: [] };
    }
    try {
      const answer = await ownerForm(formPath, { target, values, changedField: null });
      return { ...answer, errors: [] };
    } catch (error) {
      const refused = refusedFields(error);
      if (refused === null) throw error;
      // Owner pointers use `/values/<key>` while form fields use `/<key>`.
      const errors = refused.map(item => ({ ...item, field: item.field.replace(/^\/values\//, "/") }));
      // A mid-edit refresh describes the form around the draft without refusing it, so options that depend on
      // other values (a relationship's join fields follow its end classes) match what was submitted.
      const around = await ownerForm(formPath, { target, values, changedField: errors[0]!.field });
      // The owner fills the fields the draft left out with its defaults; the reader's own values stay as submitted.
      return { ...around, values: { ...around.values, ...values }, errors };
    }
  }

  async function modelCount(path: string): Promise<PanelRecordQuery> {
    const { total } = await ownerGet("ontology-model-count", z.object({
      total: z.number().int().nonnegative(),
    }), `${path}?countOnly=true`);
    return { rows: [], total };
  }

  function modelForms(typeId: string, formPath: string): Pick<ModelReads, "form" | "inlineForm" | "createForm"> {
    return {
      form: (primaryKey, params) =>
        describeForm(formPath, { kind: "object", objectType: typeId, primaryKey }, params),
      inlineForm: (primaryKey, params) =>
        describeForm(`${formPath}?mode=inline`, { kind: "object", objectType: typeId, primaryKey }, params),
      createForm: params =>
        describeForm(formPath, { kind: "draft" }, params),
    };
  }

  function objectTypeViews() {
    return ownerGet("ontology-model-object-types", z.array(objectTypeViewSchema), "/ontology/model/object-types");
  }

  async function objectTypeRead<T>(name: string, schema: z.ZodType<T>, parameters: Record<string, unknown> = {}): Promise<T> {
    const { results: [reply] } = await readViaJava(owner, [{
      source: { kind: "direct" },
      call: { type: OBJECT_TYPE, name, parameters: runtimeJsonObjectSchema.parse(parameters) },
    }], viewer);
    if (reply.status === "forbidden") throw new HttpError(403, reply.error, reply.code ?? undefined);
    if (reply.status === "empty") throw new HttpError(404, "Object type not found", "OBJECT_TYPE_NOT_FOUND");
    if (reply.status === "error")
      throw new HttpError(reply.code === "OBJECT_TYPE_NOT_FOUND" ? 404 : 502, reply.error, reply.code ?? undefined);
    return schema.parse(reply.payload);
  }

  function attributeViews(className?: string) {
    return ownerGet(
      "ontology-model-attributes",
      z.array(attributeViewSchema),
      `/ontology/model/attributes${className ? `?className=${encodeURIComponent(className)}` : ""}`,
    );
  }

  async function objectTypeLabels() {
    const views = await objectTypeViews();
    return new Map(views.map(view => [view.className, view.showName || view.className]));
  }

  const attributeReader = {
    count: () => modelCount("/ontology/model/attributes"),
    async list(params) {
      const [views, labels, classLabels] = await Promise.all([
        attributeViews(params?.className), labelsOf("attribute"), objectTypeLabels(),
      ]);
      return views.map(view => labelled(attributeRecord(view, classLabels), labels));
    },
  } satisfies Pick<ModelReads, "list" | "count">;

  const objectTypeReads = {
    ...modelForms(OBJECT_TYPE, "/ontology/model/object-type/form"),
    count: () => modelCount("/ontology/model/object-types"),
    list: () => objectTypeRead("list", panelRecordListSchema),
    record: (primaryKey: string) => objectTypeRead("record", panelRecordSchema, { primaryKey }),
  };
  const lists: Readonly<Record<string, ModelReads["list"]>> = {
    [OBJECT_TYPE]: objectTypeReads.list,
    [ATTRIBUTE]: attributeReader.list,
  };
  const counts: Readonly<Record<string, ModelReads["count"]>> = {
    [OBJECT_TYPE]: objectTypeReads.count,
    [ATTRIBUTE]: attributeReader.count,
    [RELATIONSHIP]: () => modelCount("/ontology/model/relationships"),
  };

  function readerFor<T>(readers: Readonly<Record<string, T>>, typeId: string): T {
    const reader = readers[typeId];
    if (!reader) throw new Error(`Unsupported ontology model type: ${typeId}`);
    return reader;
  }

  function describe(handlerRef: OntologyModelAction): PanelOwnerOperationDescriptor {
    const operation = modelOperations.find((item): item is ModelActionOperation =>
      item.kind === "action" && item.handlerRef === handlerRef)!;
    return panelOwnerOperationDescriptorSchema.parse({
      handlerRef,
      kind: operation.kind,
      label: tForLocale(viewer.locale, actionLabels[handlerRef]),
      effect: operation.effect,
      batch: operation.batch,
      target: { source: "input", input: operation.targetInput },
      inputSchema: cachedZodToJsonSchema(operation.inputSchema, { effectStrategy: "input" }),
      resultSchema: cachedZodToJsonSchema(operation.resultSchema, { effectStrategy: "input" }),
      ...(operation.inspectImpact && { inspectImpact: { handlerRef: operation.inspectImpact.handlerRef } }),
    });
  }

  return {
    describe,
    objectTypeNames: async () => (await objectTypeViews()).map(view => view.className),
    objectTypeOptions: () => objectTypeRead("options", panelOptionListSchema),
    resolveObjectTypes: values => objectTypeRead("resolve", panelOptionListSchema, { values }),
    list: async (typeId, params) => readerFor(lists, typeId)(params),
    count: typeId => readerFor(counts, typeId)(),
    record: async (_typeId, primaryKey) => objectTypeReads.record(primaryKey),
    form: async (_typeId, primaryKey, params) => objectTypeReads.form(primaryKey, params),
    inlineForm: async (_typeId, primaryKey, params) => objectTypeReads.inlineForm(primaryKey, params),
    createForm: async (_typeId, params) => objectTypeReads.createForm(params),
  };
}


/** The attribute list carries its rows' delete and set-primary-key facts, the same list read those operations make. */
const attributeListRegistration: RegisteredDataReadRegistration = {
  typeId: ATTRIBUTE, method: "list",
  carries: [DELETE_ATTRIBUTE, SET_PRIMARY_KEY],
  plan(context) {
    const call = defaultRegisteredJavaCall(context);
    const includeDeleteFacts = context.rowOperations.includes(DELETE_ATTRIBUTE);
    return {
      reads: [{ call: includeDeleteFacts ? { ...call, parameters: { ...call.parameters, includeDeleteFacts } } : call }],
      present: results => renderReadPayload(readyPayload(results[0]).payload, presentAttributeList),
      rowFacts(results) {
        const factsOf = attributeFactsOf(results[0]);
        return (_operation, target) => factsOf(target.primaryKey);
      },
    };
  },
};

export const ontologyModelDataReadRegistrations: RegisteredDataReadRegistration[] = [
  attributeListRegistration,
];
