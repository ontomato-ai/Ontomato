import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTRIBUTE,
  DELETE_ATTRIBUTE,
  DELETE_OBJECT_TYPE,
  DELETE_RELATIONSHIP,
  OBJECT_TYPE,
  platformObjectTypes,
  RELATIONSHIP,
  SET_PRIMARY_KEY,
} from "@ontomato/contracts/platform-object-types";
import { panelFormDescriptionSchema, panelOptionListSchema, panelRecordListSchema, panelRecordSchema } from "@ontomato/contracts/panel-projection";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import type { RegisteredDataReadContext } from "../../product-panels/registered-data-read";
import { installContentLayout } from "../../../content/layout";
import { createOntologyModelReadAdapter } from "../model-reads";

vi.mock("../../../config/application", () => ({ config: { dataQuery: { baseUrl: "http://owner.test/" } } }));

configureI18n({
  defaultLocale: "en",
  appTextLocale: "en",
  languageSwitchEnabled: false,
  packs: { en: { ...enLocaleMeta, messages: en } },
});

const owner = { domainId: "test-domain", userId: "test-owner" };
const viewer = { token: "test-viewer", locale: "en", apiKey: "viewer-key", headers: { "x-scope": "domain" } };

const objectTypes = [
  {
    className: "Device",
    showName: "",
    displayLabel: "Device",
    classDesc: "A device",
    attributeCount: 3,
    businessKeyCount: 1,
    relationshipCount: 2,
    primaryKey: { status: "ok", count: 1, name: "id", showName: "Device ID" },
    searchableAttributes: ["id", "Site", "site_id"],
  },
  {
    className: "Site",
    showName: "Site",
    displayLabel: "Site",
    classDesc: "A site",
    attributeCount: 1,
    businessKeyCount: 0,
    relationshipCount: 1,
    primaryKey: { status: "missing", count: 0 },
    searchableAttributes: [],
  },
];

const attributes = [
  {
    className: "Device",
    name: "id",
    showName: "",
    type: "varchar",
    attrDesc: "",
    enable: true,
    businessKey: false,
    primaryKey: true,
  },
  {
    className: "Device",
    name: "site_id",
    showName: "Site",
    type: "varchar",
    attrDesc: "Owning site",
    enable: false,
    businessKey: true,
    primaryKey: false,
  },
];

const option = (value: string, label: string) => ({ value, label, description: null, disabled: false, disabledReason: null });
const classOptions = [option("Device", "Device"), option("Site", "Site")];
const typeOptions = ["varchar", "int", "float", "datetime", "boolean", "text"].map(type => option(type, type));
const textField = (path: string, label: string, required: boolean) => ({
  path, label, control: { kind: "text" }, valueSchema: { type: "string" }, required, readOnly: false,
});
const selectField = (path: string, label: string, options: ReturnType<typeof option>[]) => ({
  path,
  label,
  control: { kind: "select", options },
  valueSchema: { type: "string" },
  required: true,
  readOnly: false,
});
const switchField = (path: string, label: string) => ({
  path, label, control: { kind: "switch" }, valueSchema: { type: "boolean" }, required: true, readOnly: false,
});

const objectTypeForm = {
  fields: [
    textField("/className", "API name", true),
    textField("/primaryKeyName", "Primary key name", true),
    textField("/showName", "Display name", true),
    textField("/classDesc", "Description", false),
  ],
  values: { className: "", primaryKeyName: "", showName: "", classDesc: "" },
  save: { method: "POST", path: "/ontology/model/object-type/create", bodySchema: { type: "object" } },
};

const attributeForm = {
  fields: [
    selectField("/className", "Owner object type", classOptions),
    textField("/name", "API name", true),
    selectField("/type", "Data type", typeOptions),
    textField("/showName", "Display name", true),
    textField("/attrDesc", "Description", false),
    switchField("/enable", "Enabled"),
    switchField("/businessKey", "Business key"),
    switchField("/primaryKey", "Primary key"),
  ],
  values: { className: "", name: "", type: "", showName: "", attrDesc: "", enable: true, businessKey: false, primaryKey: false },
  save: { method: "POST", path: "/ontology/model/attribute/create", bodySchema: { type: "object" } },
};

/** The owner labels its fields the same in the field-label read as in its forms. */
const labelsOf = (form: { fields: readonly { path: string; label: string }[] }) =>
  Object.fromEntries(form.fields.map(field => [field.path.slice(1), field.label]));
const fieldLabels = {
  objectType: labelsOf(objectTypeForm),
  attribute: labelsOf(attributeForm),
  relationship: {},
};

const forms: Record<string, typeof objectTypeForm> = {
  "/ontology/model/object-type/form": objectTypeForm,
};

interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown> | null;
}

function stubOwner(handler: (request: RecordedRequest) => Response | undefined) {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: NonNullable<Parameters<typeof fetch>[1]> = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    const recorded = { method: init.method ?? "GET", url, headers, body };
    requests.push(recorded);
    const response = handler(recorded);
    if (!response) throw new Error(`Unexpected owner call: ${recorded.method} ${url.pathname}${url.search}`);
    return response;
  }));
  return requests;
}

const objectTypeRows = [
  {
    primaryKey: "Device",
    label: "Device",
    fields: {
      className: "Device",
      showName: "",
      classDesc: "A device",
      attributeCount: "3",
      businessKeyCount: "1",
      relationshipCount: "2",
      primaryKey: "ok",
      primaryKeyCount: "1",
      primaryKeyName: "id",
      searchableAttributes: ["id", "Site", "site_id"],
    },
    fieldLabels: { className: "API name", primaryKeyName: "Primary key name", showName: "Display name", classDesc: "Description" },
    tones: { primaryKey: "success" },
    outputs: {
      className: "Device", primaryKeyStatus: "ok", primaryKeyName: "id", primaryKeyShowName: "Device ID",
      primaryKeyCount: 1, attributeCount: 3, businessKeyCount: 1, relationshipCount: 2,
    },
  },
  {
    primaryKey: "Site",
    label: "Site",
    fields: {
      className: "Site",
      showName: "Site",
      classDesc: "A site",
      attributeCount: "1",
      businessKeyCount: "0",
      relationshipCount: "1",
      primaryKey: "missing",
      primaryKeyCount: "0",
    },
    fieldLabels: { className: "API name", showName: "Display name", classDesc: "Description" },
    tones: { primaryKey: "warning" },
    outputs: {
      className: "Site", primaryKeyStatus: "missing", primaryKeyName: "", primaryKeyShowName: "",
      primaryKeyCount: 0, attributeCount: 1, businessKeyCount: 0, relationshipCount: 1,
    },
  },
];

function catalogRoute(request: RecordedRequest): Response | undefined {
  if (request.url.pathname === "/internal/workbench-panel-reads") {
    const { name, parameters } = (request.body!.reads as { call: { name: string; parameters: Record<string, unknown> } }[])[0]!.call;
    const device = { primaryKey: "Device", value: "Device", label: "Site (Device)", description: "A device" };
    const payload = name === "list" ? objectTypeRows : name === "options"
      ? { options: [device, { primaryKey: "Site", value: "Site", label: "Site", description: "A site" }] }
      : name === "resolve" ? { options: [device, { primaryKey: "Gone", value: "Gone", label: "Gone",
        unavailable: { reason: "This object type no longer exists." } }] }
      : { ...objectTypeRows[0], outputs: { ...objectTypeRows[0]!.outputs, modelingPath: "/ontology/visual-modeling?selectedNode=Device&back=playground" } };
    const result = parameters.primaryKey === "Missing"
      ? { status: "error", code: "OBJECT_TYPE_NOT_FOUND", error: "Object type not found" } : { status: "ready", payload };
    return Response.json({ viewer: owner, results: [result] });
  }
  if (request.method !== "GET") return undefined;
  const className = request.url.searchParams.get("className");
  switch (request.url.pathname) {
    case "/ontology/model/field-labels":
      return Response.json(fieldLabels);
    case "/ontology/model/object-types":
      return Response.json(objectTypes);
    case "/ontology/model/object-type": {
      const found = objectTypes.find(item => item.className === className);
      return found
        ? Response.json(found)
        : Response.json({ error: { code: "OBJECT_TYPE_NOT_FOUND", message: "Object type not found" } }, { status: 404 });
    }
    case "/ontology/model/attributes":
      return Response.json(className ? attributes.filter(item => item.className === className) : attributes);
    default:
      return undefined;
  }
}

function formRoute(request: RecordedRequest): Response | undefined {
  if (request.method !== "POST") return undefined;
  const form = forms[request.url.pathname];
  return form ? Response.json(form) : undefined;
}

beforeEach(() => {
  vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "fixture-service");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ontology model read adapter", () => {
  it("publishes object type detail outputs alongside the modeling path", async () => {
    stubOwner(catalogRoute);
    const adapter = createOntologyModelReadAdapter(owner, viewer);
    const detail = await adapter.record(OBJECT_TYPE, "Device");

    expect(detail).toMatchObject({
      outputs: {
        className: "Device",
        primaryKeyStatus: "ok",
        primaryKeyName: "id",
        primaryKeyShowName: "Device ID",
        primaryKeyCount: 1,
        attributeCount: 3,
        businessKeyCount: 1,
        relationshipCount: 2,
        modelingPath: "/ontology/visual-modeling?selectedNode=Device&back=playground",
      },
    });
  });

  it("lists object types and attributes with owner labels, viewer headers and no cross-call label cache", async () => {
    let refreshed = false;
    const requests = stubOwner(request => refreshed && request.url.pathname === "/internal/workbench-panel-reads"
      ? Response.json({ viewer: owner, results: [{
        status: "ready", payload: objectTypeRows.map(row => ({
          ...row, fieldLabels: { ...row.fieldLabels, className: "API name v2" },
        })),
      }] })
      : catalogRoute(request));
    const adapter = createOntologyModelReadAdapter(owner, viewer, "alice");

    const types = panelRecordListSchema.parse(await adapter.list(OBJECT_TYPE));
    expect(types).toEqual(objectTypeRows);
    refreshed = true;
    expect((await adapter.list(OBJECT_TYPE))[0]?.fieldLabels?.className).toBe("API name v2");

    const attrs = panelRecordListSchema.parse(await adapter.list(ATTRIBUTE));
    expect(attrs).toEqual([
      {
        primaryKey: '["Device","id"]',
        label: "id",
        fields: {
          className: "Device",
          classNameLabel: "Device",
          ownerObject: { kind: "reference", className: OBJECT_TYPE, primaryKey: "Device", label: "Device" },
          name: "id",
          type: "varchar",
          attrDesc: "",
          enable: "true",
          businessKey: "false",
          primaryKey: "true",
        },
        fieldLabels: {
          className: "Owner object type",
          classNameLabel: "Owner object type",
          ownerObject: "Owner object type",
          name: "API name",
          type: "Data type",
          attrDesc: "Description",
          enable: "Enabled",
          businessKey: "Business key",
          primaryKey: "Primary key",
        },
        tones: { primaryKey: "success", businessKey: "default", enable: "success" },
        outputs: { isPrimaryKey: true, className: "Device" },
      },
      {
        primaryKey: '["Device","site_id"]',
        label: "Site",
        fields: {
          className: "Device",
          classNameLabel: "Device",
          ownerObject: { kind: "reference", className: OBJECT_TYPE, primaryKey: "Device", label: "Device" },
          name: "site_id",
          type: "varchar",
          attrDesc: "Owning site",
          enable: "false",
          businessKey: "true",
          primaryKey: "false",
        },
        fieldLabels: {
          className: "Owner object type",
          classNameLabel: "Owner object type",
          ownerObject: "Owner object type",
          name: "API name",
          type: "Data type",
          attrDesc: "Description",
          enable: "Enabled",
          businessKey: "Business key",
          primaryKey: "Primary key",
        },
        tones: { primaryKey: "default", businessKey: "info", enable: "warning" },
        outputs: { isPrimaryKey: false, className: "Device" },
      },
    ]);
    expect("references" in (attrs[0] ?? {})).toBe(false);

    // The direct panel read uses the original viewer token and the service credential.
    expect(requests.every(req => req.method === "GET" || req.url.pathname === "/internal/workbench-panel-reads")).toBe(true);
    for (const req of requests) {
      expect(req.headers.get("tk")).toBe(viewer.token);
      expect(req.headers.get("Accept-Language")).toBe(viewer.locale);
      if (req.url.pathname === "/internal/workbench-panel-reads") {
        expect(req.headers.get("X-Ontomato-Query-Service-Token")).toBe("fixture-service");
      } else {
        expect(req.headers.get("X-API-Key")).toBe(viewer.apiKey);
        expect(req.headers.get("x-scope")).toBe("domain");
      }
    }
  });

  it("filters attributes by className on the Java endpoint", async () => {
    const requests = stubOwner(request => catalogRoute(request) ?? formRoute(request));
    const adapter = createOntologyModelReadAdapter(owner, viewer);

    await adapter.list(ATTRIBUTE, { className: "Device" });

    expect(requests.some(r => r.url.pathname === "/ontology/model/attributes" && r.url.search === "?className=Device")).toBe(true);
  });

  it("reads an object type record and surfaces a 404 when missing", async () => {
    stubOwner(request => request.url.pathname === "/ontology/model/object-types"
      ? Response.json([{ ...objectTypes[0], showName: "Smart Device" }, objectTypes[1]])
      : catalogRoute(request));
    const adapter = createOntologyModelReadAdapter(owner, viewer);

    const objectType = panelRecordSchema.parse(await adapter.record(OBJECT_TYPE, "Device"));
    expect(objectType).toMatchObject({
      primaryKey: "Device",
      label: "Device",
      fields: { attributeCount: "3", primaryKey: "ok", primaryKeyName: "id" },
      fieldLabels: { className: "API name", showName: "Display name", classDesc: "Description" },
      tones: { primaryKey: "success" },
      outputs: { primaryKeyStatus: "ok", primaryKeyName: "id", attributeCount: 3, businessKeyCount: 1, relationshipCount: 2 },
    });

    await expect(adapter.record(OBJECT_TYPE, "Missing"))
      .rejects.toMatchObject({ status: 404, message: "Object type not found" });
  });

  it.each([
    [{ status: "multiple", count: 2 }, "danger"],
    [{ status: "disabled", count: 1, name: "id", showName: "Device ID" }, "warning"],
  ])("reports the owner's primary key state and count", async (primaryKey, tone) => {
    stubOwner(request => request.url.pathname === "/internal/workbench-panel-reads"
      ? Response.json({ viewer: owner, results: [{ status: "ready", payload: {
        ...objectTypeRows[0], tones: { primaryKey: tone }, fields: { primaryKeyCount: String(primaryKey.count) },
        outputs: { primaryKeyStatus: primaryKey.status, primaryKeyCount: primaryKey.count },
      } }] })
      : catalogRoute(request));
    const adapter = createOntologyModelReadAdapter(owner, viewer);

    expect(await adapter.record(OBJECT_TYPE, "Device")).toMatchObject({
      tones: { primaryKey: tone },
      fields: { primaryKeyCount: String(primaryKey.count) },
      outputs: { primaryKeyStatus: primaryKey.status, primaryKeyCount: primaryKey.count },
    });
  });

  it("describes edit forms and create forms with the right targets and changedField refreshes", async () => {
    const formRequests: Record<string, unknown>[] = [];
    stubOwner(request => {
      if (request.method === "POST" && forms[request.url.pathname]) {
        formRequests.push(request.body!);
        return Response.json(forms[request.url.pathname]);
      }
      return catalogRoute(request);
    });
    const adapter = createOntologyModelReadAdapter(owner, viewer);

    const create = panelFormDescriptionSchema.parse(await adapter.createForm(OBJECT_TYPE, {}));
    expect(formRequests.at(-1)).toEqual({ target: { kind: "draft" }, changedField: null });
    expect(create.errors).toEqual([]);
    expect(create.fields.map(field => field.path)).toContain("/primaryKeyName");

    await adapter.form(OBJECT_TYPE, "Device", {});
    expect(formRequests.at(-1)).toEqual({
      target: { kind: "object", objectType: OBJECT_TYPE, primaryKey: "Device" },
      changedField: null,
    });
  });

  it("merges 422 field validation refusals into the object type draft", async () => {
    const refreshes: unknown[] = [];
    stubOwner(request => {
      if (request.method !== "POST" || !forms[request.url.pathname]) return catalogRoute(request);
      const body = request.body!;
      if (body.changedField !== null) refreshes.push(body);
      if (body.values !== undefined && body.changedField === null) {
        return Response.json({
          error: {
            code: "FIELD_VALIDATION_FAILED",
            message: "Some fields are invalid",
            fields: [{ field: "/values/showName", code: "required", message: "A display name is required" }],
          },
        }, { status: 422 });
      }
      return Response.json(forms[request.url.pathname]);
    });
    const adapter = createOntologyModelReadAdapter(owner, viewer);
    const createDraft = { className: "Pump", primaryKeyName: "pump_no", showName: "", classDesc: "" };

    const createResult = panelFormDescriptionSchema.parse(await adapter.createForm(OBJECT_TYPE, { values: createDraft }));
    expect(createResult).toMatchObject({
      values: createDraft,
      errors: [{ field: "/showName", code: "required", message: "A display name is required" }],
    });
    expect(createResult.fields.map(field => field.path)).toContain("/primaryKeyName");
    // The form is re-described around the refused draft, not the empty opening form.
    expect(refreshes.at(-1)).toEqual({ target: { kind: "draft" }, values: createDraft, changedField: "/showName" });
    // A partial draft keeps the owner's defaults for the fields it left out.
    const partial = panelFormDescriptionSchema.parse(await adapter.createForm(OBJECT_TYPE, { values: { showName: "" } }));
    expect(partial.values).toEqual({ ...objectTypeForm.values, showName: "" });
  });

  it("returns normalized values on valid object type draft checks", async () => {
    const normalized = { className: "Pump", primaryKeyName: "pump_no", showName: "Pump", classDesc: "" };
    stubOwner(request => {
      if (request.method === "POST" && request.url.pathname === "/ontology/model/object-type/form") {
        if (request.body?.values !== undefined && request.body.changedField === null) {
          return Response.json({ ...objectTypeForm, values: normalized });
        }
        return Response.json(objectTypeForm);
      }
      return catalogRoute(request);
    });
    const adapter = createOntologyModelReadAdapter(owner, viewer);
    const draft = { className: "Pump ", primaryKeyName: "pump_no", showName: "Pump", classDesc: "" };

    const form = panelFormDescriptionSchema.parse(await adapter.createForm(OBJECT_TYPE, { values: draft }));
    expect(form.values).toEqual(normalized);
    expect(form.errors).toEqual([]);

    await expect(adapter.list("platform:Unknown")).rejects.toThrow("Unsupported ontology model type: platform:Unknown");
  });

  it("describes each registered action operation from the operation the coordinator dispatches", () => {
    const adapter = createOntologyModelReadAdapter(owner, viewer);
    for (const [typeId, operation] of [
      [OBJECT_TYPE, DELETE_OBJECT_TYPE],
      [ATTRIBUTE, DELETE_ATTRIBUTE],
      [ATTRIBUTE, SET_PRIMARY_KEY],
      [RELATIONSHIP, DELETE_RELATIONSHIP],
    ] as const) {
      // An operation is described by the operations read of the member that names it, not by a read of its own.
      expect(platformObjectTypes[typeId]!.reads).not.toHaveProperty([`${operation}.describe`]);
      expect(platformObjectTypes[typeId]!.operations).toContain(operation);
    }

    expect(adapter.describe(DELETE_OBJECT_TYPE)).toMatchObject({
      handlerRef: DELETE_OBJECT_TYPE,
      label: "Delete object type",
      effect: "write",
      batch: false,
      target: { source: "input", input: "objectType" },
      inspectImpact: { handlerRef: `${DELETE_OBJECT_TYPE}.inspect-impact` },
    });
    const setPrimaryKey = adapter.describe(SET_PRIMARY_KEY);
    expect(setPrimaryKey).toMatchObject({ label: "Set as primary key", target: { source: "input", input: "attribute" } });
    expect(setPrimaryKey.inspectImpact).toEqual({ handlerRef: `${SET_PRIMARY_KEY}.inspect-impact` });
    expect(adapter.describe(DELETE_RELATIONSHIP).target).toEqual({ source: "input", input: "relationship" });
  });

  it("forwards mode=inline for inlineForm reads and preserves submitOn declarations", async () => {
    const requestedUrls: string[] = [];
    stubOwner(request => {
      if (request.method === "POST" && request.url.pathname === "/ontology/model/object-type/form") {
        requestedUrls.push(`${request.url.pathname}${request.url.search}`);
        return Response.json({
          ...objectTypeForm,
          fields: [
            {
              path: "/showName",
              label: "Display name",
              required: false,
              readOnly: false,
              valueSchema: { type: "string" },
              control: { kind: "text" },
              submitOn: "blur",
            },
          ],
        });
      }
      return catalogRoute(request);
    });
    const adapter = createOntologyModelReadAdapter(owner, viewer);
    const objectInline = panelFormDescriptionSchema.parse(await adapter.inlineForm(OBJECT_TYPE, "Device"));
    expect(requestedUrls).toEqual([
      "/ontology/model/object-type/form?mode=inline",
    ]);
    expect(objectInline.fields[0]?.submitOn).toBe("blur");
  });

  it("offers the classes as picker options and resolves chosen class names, keeping a vanished one as unavailable", async () => {
    const views = [{ ...objectTypes[0], showName: "Site" }, objectTypes[1]];
    stubOwner(request => request.url.pathname === "/ontology/model/object-types"
      ? Response.json(views)
      : catalogRoute(request));
    const adapter = createOntologyModelReadAdapter(owner, viewer);

    const options = panelOptionListSchema.parse(await adapter.objectTypeOptions());
    expect(options).toEqual({ options: [
      { primaryKey: "Device", value: "Device", label: "Site (Device)", description: "A device" },
      { primaryKey: "Site", value: "Site", label: "Site", description: "A site" },
    ] });
    const values = ["Device", "Gone"];
    const resolved = panelOptionListSchema.parse(await adapter.resolveObjectTypes(values));
    expect(resolved).toEqual({ options: [
      { primaryKey: "Device", value: "Device", label: "Site (Device)", description: "A device" },
      { primaryKey: "Gone", value: "Gone", label: "Gone", unavailable: { reason: "This object type no longer exists." } },
    ] });
  });
});

it("carries the attribute form's optional-values column through the contract as the owner declares it", async () => {
  // The shape the Java owner emits for a text or numeric attribute: three columns, and a tone choice that is cleared
  // instead of offered as an empty option.
  const optionsField = {
    path: "/options",
    label: "Optional values",
    required: false,
    readOnly: false,
    valueSchema: {
      type: "array",
      title: "Optional values",
      items: {
        type: "object",
        properties: {
          value: { type: ["string", "number"] },
          label: { type: "string" },
          tone: { type: ["string", "null"] },
        },
        required: ["value", "label"],
        additionalProperties: false,
      },
    },
    control: {
      kind: "object-array",
      itemKeyPath: "/value",
      presentation: "table",
      itemFields: [
        { path: "/value", label: "Value", required: true, readOnly: false, valueSchema: { type: "string", title: "Value" }, control: { kind: "text" } },
        { path: "/label", label: "Display name", required: true, readOnly: false, valueSchema: { type: "string", title: "Display name" }, control: { kind: "text" } },
        {
          path: "/tone",
          label: "Tone",
          required: false,
          readOnly: false,
          valueSchema: { type: ["string", "null"], title: "Tone" },
          control: {
            kind: "select",
            clearable: true,
            options: ["default", "info", "success", "warning", "danger"].map(tone => ({
              value: tone, label: tone, description: null, disabled: false, disabledReason: null,
            })),
          },
        },
      ],
      defaultItem: { value: "", label: "", tone: null },
    },
  };
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  const { readPanelOwnerData } = await import("../../product-panels/registered-read-plan");
  vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "owner-service");
  const payload = {
    ...attributeForm,
    fields: [...attributeForm.fields, optionsField],
    values: { ...attributeForm.values, options: [{ value: "DRAFT", label: "Draft", tone: "warning" }] },
    errors: [],
  };
  stubOwner(request => {
    expect(request.url.pathname).toBe("/internal/workbench-panel-reads");
    expect(request.body).toMatchObject({
      kind: "read",
      reads: [{ source: { kind: "direct" }, call: { type: ATTRIBUTE, name: "createForm", parameters: {} } }],
    });
    return Response.json({
      viewer: { ...owner, userName: "Test reader" },
      results: [{ status: "ready", payload }],
    });
  });

  const form = panelFormDescriptionSchema.parse(await readPanelOwnerData(
    owner, viewer, { kind: "platform", typeId: ATTRIBUTE, method: "createForm" }, {}, {} as RegisteredDataReadContext["projection"],
  ));
  expect(form).toEqual(payload);
  const options = form.fields.find(field => field.path === "/options");
  expect(options?.control).toMatchObject({ kind: "object-array", presentation: "table", itemKeyPath: "/value" });
  expect(form.values.options).toEqual([{ value: "DRAFT", label: "Draft", tone: "warning" }]);
});
