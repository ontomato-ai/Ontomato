import { describe, expect, it, vi } from "vitest";
import {
  describePanelOperationFromDeclaration, panelOperationDeclarationSchema, panelOwnerOperationDescriptorSchema,
} from "@ontomato/contracts/panel-operations";
import { HttpError } from "../../../utils/errors";
import { readViaJava } from "../../product-panels/java-panel-reads";
import type { PanelOperationHost } from "../../product-panels/server-operations";
import {
  ACTIONS_EXECUTE, OBJECT_ACTION_TARGET, describeObjectAction, mergeObjectActionBoundParams, objectActionDeclaration,
  objectActionOperation, resolveObjectAction, serializeObjectActionParamValue,
  type ResolvedTargetedObjectAction, type ResolvedUntargetedObjectAction,
} from "../object-actions";

/*
 * A published Action executed on one customer object: declared from its stored parameters, resolved through the data
 * engine's form as the authority, described from that same declaration, and executed through the owner's form and execute
 * with the owner's own refusals.
 */

vi.mock("../../product-panels/java-panel-reads", () => ({ readViaJava: vi.fn() }));

type Init = NonNullable<Parameters<typeof fetch>[1]>;
function hostWith(answers: Record<string, (init: Init) => Response>) {
  const sent: { path: string; init: Init }[] = [];
  const actor = { owner: { domainId: "d", userId: "U" }, credentials: { token: "U-token", locale: "en" } };
  const host: PanelOperationHost = {
    initiator: actor,
    executor: actor,
    async request(path, init) {
      sent.push({ path, init });
      const answer = answers[path];
      if (!answer) throw new Error(`Unexpected owner request: ${path}`);
      return answer(init);
    },
    async requestWorkbench() {
      throw new Error("The action owner does not use the workbench request");
    },
  };
  return { host, sent };
}

const order = { objectType: "Order", primaryKey: "00123" };
const stored = {
  id: "approve-order", name: "Approve order", status: "PUBLISHED", codeHash: "hash-1",
  target: { className: "Order", keyParameter: "order_id" },
  function: {
    name: "approve_order", code: "# ontomato-python:2",
    parameters: [
      { name: "order_id", type: "TYPE_STRING", description: "Order key" },
      { name: "note", type: "TYPE_STRING", description: "Why" },
      { name: "amount", type: "TYPE_NUMBER", description: null },
    ],
  },
};
const declaration = objectActionDeclaration(stored);
const field = (key: string, label: string, required: boolean) => ({
  key, label, required, defaultValue: null, help: null, type: "text" as const, multiline: false, placeholder: null,
  maxLength: 200,
});
const openedForm = {
  fields: [field("order_id", "Order", true), field("note", "Note", false), field("amount", "Amount", true)],
  values: { order_id: "00123", note: "", amount: "" },
  errors: [],
  parameters: null,
};
const ok = (data: unknown) => () => Response.json({ success: true, data });
const refused = (code: string, message: string) => () => Response.json({ success: false, code, message });

const resolved: ResolvedTargetedObjectAction = {
  actionId: "approve-order", codeHash: "hash-1", name: "Approve order", keyParameter: "order_id", object: order,
  affects: [], declaration,
};

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(HttpError);
  return error as HttpError;
}

describe("resolving an action on a customer object", () => {
  it("reads the action, then opens its form with the object's key bound and read-only", async () => {
    const { host, sent } = hostWith({
      "/api/data-query/action/queryById": ok(stored),
      "/api/data-query/action/form": ok(openedForm),
    });

    expect(await resolveObjectAction(host, { actionId: "approve-order", object: order })).toEqual({
      ...resolved,
      declaration: objectActionDeclaration(stored, new Map([["note", "Note"], ["amount", "Amount"]])),
    });
    expect(sent.map(request => request.path)).toEqual(["/api/data-query/action/queryById", "/api/data-query/action/form"]);
    expect(JSON.parse(String(sent[1]?.init.body))).toEqual({
      id: "approve-order", parameters: { order_id: "00123" }, readOnlyParameters: ["order_id"],
    });
  });

  it("refuses an action for another object type without opening its form", async () => {
    const { host, sent } = hostWith({ "/api/data-query/action/queryById": ok(stored) });

    const error = await rejection(resolveObjectAction(host, { actionId: "approve-order", object: { ...order, objectType: "Invoice" } }));
    expect([error.status, error.code]).toEqual([409, "ACTION_TARGET_MISMATCH"]);
    expect(sent).toHaveLength(1);
  });

  it("refuses an action without a target when given an object, refuses a targeted action without an object, and refuses a missing action", async () => {
    const untargeted = hostWith({ "/api/data-query/action/queryById": ok({ ...stored, target: null }) });
    const noTarget = await rejection(resolveObjectAction(untargeted.host, { actionId: "approve-order", object: order }));
    expect([noTarget.status, noTarget.code]).toEqual([409, "ACTION_NOT_OBJECT_ACTION"]);

    const needsTarget = hostWith({ "/api/data-query/action/queryById": ok(stored) });
    const missingObject = await rejection(resolveObjectAction(needsTarget.host, { actionId: "approve-order" }));
    expect([missingObject.status, missingObject.code]).toEqual([409, "ACTION_TARGET_REQUIRED"]);
    expect(needsTarget.sent).toHaveLength(1);

    const absent = hostWith({ "/api/data-query/action/queryById": ok(null) });
    const missing = await rejection(resolveObjectAction(absent.host, { actionId: "approve-order", object: order }));
    expect([missing.status, missing.code]).toEqual([404, "ACTION_NOT_FOUND"]);
  });

  it("resolves a targetless action without an object and opens /action/form with empty parameters", async () => {
    const createStored = {
      id: "create-order", name: "Create order", status: "PUBLISHED", codeHash: "hash-create",
      target: null,
      definition: { affects: ["Order", "Order", "AuditLog"] },
      function: {
        name: "create_order", code: "# ontomato-python:2",
        parameters: [
          { name: "customer", type: "TYPE_STRING", description: "Customer name" },
          { name: "amount", type: "TYPE_NUMBER", description: null },
        ],
      },
    };
    const createDeclaration = objectActionDeclaration(createStored);
    expect(createDeclaration).toEqual({
      id: "create-order",
      kind: "action",
      effect: "write",
      target: { source: "none" },
      batch: false,
      inputSchema: {
        type: "object",
        properties: {
          values: {
            type: "object",
            properties: {
              customer: { type: "string", title: "customer", description: "Customer name" },
              amount: { type: "string", title: "amount", contentMediaType: "application/json" },
            },
            additionalProperties: false,
          },
        },
        required: ["values"],
        additionalProperties: false,
      },
    });

    const { host, sent } = hostWith({
      "/api/data-query/action/queryById": ok(createStored),
      "/api/data-query/action/form": ok({ fields: [], values: {}, errors: [], parameters: null }),
    });
    const resolvedCreate = await resolveObjectAction(host, { actionId: "create-order" });
    expect(resolvedCreate).toEqual({
      actionId: "create-order",
      codeHash: "hash-create",
      name: "Create order",
      keyParameter: null,
      object: null,
      affects: ["Order", "AuditLog"],
      declaration: createDeclaration,
    } satisfies ResolvedUntargetedObjectAction);
    expect(JSON.parse(String(sent[1]?.init.body))).toEqual({
      id: "create-order", parameters: {}, readOnlyParameters: [],
    });

    const descriptor = describeObjectAction(resolvedCreate);
    expect(panelOwnerOperationDescriptorSchema.parse(descriptor)).toMatchObject({
      handlerRef: ACTIONS_EXECUTE, label: "Create order", effect: "write", batch: false,
      target: { source: "none" }, inputSchema: createDeclaration.inputSchema,
    });
  });

  it("answers the form's refusals in the owner's words: ungranted is forbidden, missing is not found, the rest conflict", async () => {
    const cases = [
      ["ACTION_NOT_GRANTED", "No role grants this action", 403],
      ["ACTION_NOT_FOUND", "Action is outside the current domain", 404],
      ["ACTION_NOT_EXECUTABLE", "Action not published", 409],
    ] as const;
    for (const [code, message, status] of cases) {
      const { host } = hostWith({
        "/api/data-query/action/queryById": ok(stored),
        "/api/data-query/action/form": refused(code, message),
      });
      const error = await rejection(resolveObjectAction(host, { actionId: "approve-order", object: order }));
      expect([error.status, error.code, error.message]).toEqual([status, code, message]);
    }

    const { host } = hostWith({
      "/api/data-query/action/queryById": ok(stored),
      "/api/data-query/action/form": () => Response.json({ success: false, message: "Data engine failed" }),
    });
    const failure = await rejection(resolveObjectAction(host, { actionId: "approve-order", object: order }));
    expect([failure.status, failure.code]).toEqual([500, "ACTION_FORM_FAILED"]);
  });
});

describe("declaring and describing an action on a customer object", () => {
  it("declares one text value per stored parameter except the bound key, JSON text for a non-text type, none required", () => {
    expect(panelOperationDeclarationSchema.parse(declaration)).toEqual(declaration);
    expect(declaration).toEqual({
      id: "approve-order", kind: "action", effect: "write", batch: false, target: { source: "input", input: OBJECT_ACTION_TARGET },
      inputSchema: {
        type: "object",
        properties: {
          values: {
            type: "object",
            properties: {
              note: { type: "string", title: "note", description: "Why" },
              amount: { type: "string", title: "amount", contentMediaType: "application/json" },
            },
            additionalProperties: false,
          },
        },
        required: ["values"],
        additionalProperties: false,
      },
    });
  });

  it("describes the shared handler from the same declaration an author reads", () => {
    const descriptor = describeObjectAction(resolved);

    expect(panelOwnerOperationDescriptorSchema.parse(descriptor)).toEqual(descriptor);
    expect(descriptor).toEqual(describePanelOperationFromDeclaration(declaration, {
      handlerRef: ACTIONS_EXECUTE, label: "Approve order", resultSchema: descriptor.resultSchema,
    }));
    expect(descriptor).toMatchObject({
      handlerRef: ACTIONS_EXECUTE, label: "Approve order", effect: "write", batch: false,
      target: { source: "input", input: "target" }, inputSchema: declaration.inputSchema,
    });
    expect(descriptor.inspectImpact).toBeUndefined();
  });
});

describe("executing an action on a customer object", () => {
  const operation = objectActionOperation(resolved);
  const target = { kind: "object" as const, ...order };

  it("binds the action and accepts only its own object", () => {
    expect(operation).toMatchObject({
      handlerRef: ACTIONS_EXECUTE, binding: { kind: "Action", id: "approve-order" }, kind: "action", batch: false,
      targetType: "Order", targetInput: "target",
    });
    expect(operation.targetSchema.safeParse(target).success).toBe(true);
    expect(operation.targetSchema.safeParse({ ...target, primaryKey: "00124" }).success).toBe(false);
    expect(operation.targetSchema.safeParse({ ...target, objectType: "Invoice" }).success).toBe(false);
    expect(operation.inputSchema.safeParse({ values: { note: "ok", amount: "10" } }).success).toBe(true);
    expect(operation.inputSchema.safeParse({ values: { unknownParam: "x" } }).success).toBe(false);
    expect(operation.inputSchema.safeParse({ values: { order_id: "00124" } }).success).toBe(false);
  });

  it("names the object as the confirming person reads it from the customer ontology owner", async () => {
    const { host } = hostWith({});
    const initiator = { owner: { userId: "confirming", domainId: "d" }, credentials: { token: "confirming-token" } };
    const confirmingHost = { ...host, initiator };
    vi.mocked(readViaJava).mockResolvedValueOnce({ viewer: initiator.owner, results: [{
      status: "ready", payload: { className: "Order", primaryKey: "00123", label: "Order 00123 · ACME", fields: { name: "Order 00123 · ACME" } },
    }] });
    expect(await operation.targetLabel(confirmingHost, target)).toBe("Order 00123 · ACME");
    expect(readViaJava).toHaveBeenCalledWith(initiator.owner, [{
      source: { kind: "direct" }, call: { type: "customer:ObjectType", name: "record", parameters: { className: "Order", primaryKey: "00123" } },
    }], initiator.credentials);

    vi.mocked(readViaJava).mockResolvedValueOnce({ viewer: initiator.owner, results: [{ status: "forbidden", error: "No data permission" }] });
    await expect(operation.targetLabel(confirmingHost, target)).rejects.toMatchObject({ status: 403, message: "No data permission" });
  });

  it("checks the values through the owner's form, then executes its typed parameters", async () => {
    const { host, sent } = hostWith({
      "/api/data-query/action/form": ok({
        ...openedForm, values: { order_id: "00123", note: "", amount: "12.5" },
        parameters: { order_id: "00123", amount: 12.5 },
      }),
      "/api/data-query/action/execute": ok({
        result: "{\"answer\":true}", error: null, spendTime: 3, affects: ["Order", "Payment"], partialQuery: null,
      }),
    });

    const outcome = await operation.execute(host, target, { values: { amount: "12.5" } }, "intent-1");

    expect(outcome).toEqual({
      kind: "success", data: { result: "{\"answer\":true}", affects: ["Order", "Payment"] },
      affected: { objects: [order], objectTypes: ["Order", "Payment"] },
    });
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      id: "approve-order", parameters: { order_id: "00123" }, readOnlyParameters: ["order_id"],
      values: { amount: "12.5" },
    });
    const body = sent[1]?.init.body as FormData;
    expect(body.get("id")).toBe("approve-order");
    expect(JSON.parse(String(body.get("param")))).toEqual({ order_id: "00123", amount: 12.5 });
  });

  it("keeps the owner's preview refusal of /action/execute as it answered", async () => {
    const { host } = hostWith({
      "/api/data-query/action/form": ok({ ...openedForm, parameters: { order_id: "00123" } }),
      "/api/data-query/action/execute": () => Response.json({
        success: false, code: "PREVIEW_WRITE_FORBIDDEN", message: "预览里不执行写操作，动作的对错用动作试跑验",
      }, { status: 422 }),
    });

    expect(await operation.execute(host, target, { values: {} }, "intent-1")).toEqual({
      kind: "refusal", code: "PREVIEW_WRITE_FORBIDDEN", message: "预览里不执行写操作，动作的对错用动作试跑验",
    });
  });

  it("forwards explicit empty string and JSON null clear values to /action/form and /action/execute without dropping them", async () => {
    const { host, sent } = hostWith({
      "/api/data-query/action/form": ok({
        ...openedForm,
        values: { order_id: "00123", note: "", amount: "null" },
        parameters: { order_id: "00123", note: "", amount: null },
      }),
      "/api/data-query/action/execute": ok({
        result: "{\"cleared\":true}", error: null, spendTime: 2, affects: ["Order"], partialQuery: null,
      }),
    });

    const outcome = await operation.execute(host, target, { values: { note: "", amount: "null" } }, "intent-1");

    expect(outcome).toEqual({
      kind: "success",
      data: { result: "{\"cleared\":true}", affects: ["Order"] },
      affected: { objects: [order], objectTypes: ["Order"] },
    });
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      id: "approve-order",
      parameters: { order_id: "00123" },
      readOnlyParameters: ["order_id"],
      values: { note: "", amount: "null" },
    });
    const body = sent[1]?.init.body as FormData;
    expect(JSON.parse(String(body.get("param")))).toEqual({ order_id: "00123", note: "", amount: null });
  });

  it("refuses invalid values with the owner's field errors and does not execute", async () => {
    const errors = [{ field: "/values/amount", code: "required", message: "Amount is required" }];
    const { host, sent } = hostWith({ "/api/data-query/action/form": ok({ ...openedForm, errors }) });

    expect(await operation.execute(host, target, { values: {} }, "intent-1"))
      .toEqual({ kind: "refusal", code: "ACTION_INPUT_INVALID", message: "Amount is required", errors });
    expect(sent).toHaveLength(1);
  });

  it("keeps the owner's coded execution refusal and reports an uncoded one as a failure", async () => {
    const answers = (execute: () => Response) => hostWith({
      "/api/data-query/action/form": ok({ ...openedForm, parameters: { order_id: "00123" } }),
      "/api/data-query/action/execute": execute,
    });

    const precondition = answers(refused("ACTION_PRECONDITION_FAILED", "Preconditions are not met: still open"));
    expect(await operation.execute(precondition.host, target, { values: {} }, "intent-1")).toEqual({
      kind: "refusal", code: "ACTION_PRECONDITION_FAILED", message: "Preconditions are not met: still open",
    });

    const crashed = answers(() => Response.json({ success: false, message: "Traceback: ZeroDivisionError" }));
    expect(await operation.execute(crashed.host, target, { values: {} }, "intent-1")).toEqual({
      kind: "failure", code: "ACTION_EXECUTE_FAILED", message: "Traceback: ZeroDivisionError",
    });
  });

  it("leaves an execution without an owner answer to the coordinator", async () => {
    const { host } = hostWith({
      "/api/data-query/action/form": ok({ ...openedForm, parameters: { order_id: "00123" } }),
      "/api/data-query/action/execute": () => new Response("Bad gateway", { status: 502 }),
    });

    const error = await rejection(operation.execute(host, target, { values: {} }, "intent-1"));
    expect([error.status, error.code]).toEqual([502, "OWNER_UNAVAILABLE"]);
  });
});

describe("executing a targetless customer action", () => {
  const createStored = {
    id: "create-order", name: "Create order", status: "PUBLISHED", codeHash: "hash-create",
    target: null,
    function: {
      name: "create_order", code: "# ontomato-python:2",
      parameters: [
        { name: "customer", type: "TYPE_STRING", description: "Customer name" },
        { name: "amount", type: "TYPE_NUMBER", description: null },
      ],
    },
  };
  const resolvedCreate: ResolvedUntargetedObjectAction = {
    actionId: "create-order", codeHash: "hash-create", name: "Create order", keyParameter: null, object: null,
    affects: ["Order"], declaration: objectActionDeclaration(createStored),
  };
  const operation = objectActionOperation(resolvedCreate);

  it("accepts only target: null and executes with empty bound parameters returning affected.objectTypes", async () => {
    expect(operation.targetSchema.safeParse(null).success).toBe(true);
    expect(operation.targetSchema.safeParse({ kind: "object", ...order }).success).toBe(false);
    expect(operation.targetSchema.safeParse({ kind: "draft" }).success).toBe(false);

    const { host, sent } = hostWith({
      "/api/data-query/action/form": ok({
        fields: [field("customer", "Customer", true), field("amount", "Amount", true)],
        values: { customer: "ACME", amount: "42" }, errors: [],
        parameters: { customer: "ACME", amount: 42 },
      }),
      "/api/data-query/action/execute": ok({
        result: "{\"ok\":true}", error: null, spendTime: 2, affects: ["Order", "Order", "Payment"], partialQuery: null,
      }),
    });

    const outcome = await operation.execute(host, null, { values: { customer: "ACME", amount: "42" } }, "intent-create");
    expect(outcome).toEqual({
      kind: "success",
      data: { result: "{\"ok\":true}", affects: ["Order", "Order", "Payment"] },
      affected: { objects: [], objectTypes: ["Order", "Payment"] },
    });
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      id: "create-order", parameters: {}, readOnlyParameters: [], values: { customer: "ACME", amount: "42" },
    });
    const body = sent[1]?.init.body as FormData;
    expect(body.get("id")).toBe("create-order");
    expect(JSON.parse(String(body.get("param")))).toEqual({ customer: "ACME", amount: 42 });
  });

  it("serializes and merges boundParams into input.values without writing top-level keys", () => {
    const schema = objectActionDeclaration({
      id: "create-student",
      target: null,
      function: {
        parameters: [
          { name: "campus", type: "TYPE_STRING", description: null },
          { name: "limit", type: "TYPE_NUMBER", description: null },
          { name: "meta", type: "TYPE_OBJECT", description: null },
          { name: "note", type: "TYPE_STRING", description: null },
        ],
      },
    }).inputSchema;

    expect(serializeObjectActionParamValue(null, false)).toBe("");
    expect(serializeObjectActionParamValue(null, true)).toBe("null");
    expect(serializeObjectActionParamValue("north", false)).toBe("north");
    expect(serializeObjectActionParamValue("north", true)).toBe("\"north\"");
    expect(serializeObjectActionParamValue(10, true)).toBe("10");

    const fail = (key: string): never => {
      throw new Error(`mismatch:${key}`);
    };

    // Injects into values and accepts semantically equivalent JSON formatting.
    expect(mergeObjectActionBoundParams(
      { values: { meta: "{ \"b\": 2, \"a\": 1 }", note: "ok" } },
      { campus: "north", limit: 10, meta: { a: 1, b: 2 } },
      schema,
      fail,
    )).toEqual({
      values: {
        campus: "north",
        limit: "10",
        meta: "{\"a\":1,\"b\":2}",
        note: "ok",
      },
    });

    // Rejects mismatched text or JSON values inside input.values.
    expect(() => mergeObjectActionBoundParams(
      { values: { campus: "south" } },
      { campus: "north" },
      schema,
      fail,
    )).toThrow("mismatch:campus");

    expect(() => mergeObjectActionBoundParams(
      { values: { limit: "11" } },
      { limit: 10 },
      schema,
      fail,
    )).toThrow("mismatch:limit");

    // Preserves malformed non-object values untouched for strict schema validation to reject.
    expect(mergeObjectActionBoundParams(
      { values: "bad" },
      { campus: "north" },
      schema,
      fail,
    )).toEqual({ values: "bad" });
  });
});

describe("customer actions with TYPE_FILE parameters", () => {
  const maxFileBytes = 10 * 1024 * 1024;
  const uploadStored = {
    id: "parse-invoice",
    name: "Parse invoice",
    status: "PUBLISHED",
    codeHash: "hash-file",
    maxFileBytes,
    target: { className: "Order", keyParameter: "order_id" },
    function: {
      name: "parse_invoice",
      parameters: [
        { name: "order_id", type: "TYPE_STRING", description: "Order ID" },
        { name: "primary_doc", type: "TYPE_FILE", description: "Primary PDF" },
        { name: "attachment", type: "TYPE_FILE", description: "Optional attachment" },
        { name: "note", type: "TYPE_STRING", description: "Note" },
      ],
    },
  };

  it("declares JSON Pointer uploads[] from the owner's maxFileBytes and refuses missing maxFileBytes", () => {
    const declaration = objectActionDeclaration(uploadStored);
    expect(declaration.uploads).toEqual([
      { input: "/values/primary_doc", maxBytes: maxFileBytes },
      { input: "/values/attachment", maxBytes: maxFileBytes },
    ]);
    const withoutLimit = { ...uploadStored, maxFileBytes: undefined };
    expect(() => objectActionDeclaration(withoutLimit)).toThrow(/maxFileBytes/);
  });

  it("sends file metadata only to /action/form and binary parts with fileMap to /action/execute", async () => {
    const resolvedFile: ResolvedTargetedObjectAction = {
      actionId: "parse-invoice",
      codeHash: "hash-file",
      name: "Parse invoice",
      keyParameter: "order_id",
      object: order,
      affects: ["Order"],
      declaration: objectActionDeclaration(uploadStored),
    };
    const op = objectActionOperation(resolvedFile);
    expect(op.uploads).toEqual([
      { input: "/values/primary_doc", maxBytes: maxFileBytes },
      { input: "/values/attachment", maxBytes: maxFileBytes },
    ]);
    const uploadId = "00000000-0000-4000-8000-000000000099";
    expect(op.inputSchema.safeParse({
      values: { primary_doc: { kind: "upload", uploadId }, attachment: null, note: "check" },
    }).success).toBe(true);
    expect(op.inputSchema.safeParse({
      values: { primary_doc: "not-a-file-input" },
    }).success).toBe(false);

    const pdfBytes = Buffer.from("%PDF-1.4\nbinary");
    const { host, sent } = hostWith({
      "/api/data-query/action/form": ok({
        fields: [
          field("order_id", "Order ID", false),
          field("primary_doc", "Primary PDF", true),
          field("attachment", "Optional attachment", true),
          field("note", "Note", false),
        ],
        values: {
          order_id: "00123",
          primary_doc: JSON.stringify({ name: "invoice.pdf", size: pdfBytes.length, mime: "application/pdf" }),
          attachment: "",
          note: "check",
        },
        errors: [],
        parameters: {
          order_id: "00123",
          primary_doc: { name: "invoice.pdf", size: pdfBytes.length, mime: "application/pdf" },
          attachment: null,
          note: "check",
        },
      }),
      "/api/data-query/action/execute": ok({
        result: "{\"invoiceNo\":\"INV-42\"}",
        error: null,
        spendTime: 18,
        affects: ["Order"],
        partialQuery: null,
      }),
    });

    const outcome = await op.execute(host, { kind: "object", ...order }, {
      values: {
        primary_doc: { name: "invoice.pdf", size: pdfBytes.length, mime: "application/pdf", bytes: pdfBytes },
        attachment: null,
        note: "check",
      },
    }, "intent-file");

    expect(outcome).toEqual({
      kind: "success",
      data: { result: "{\"invoiceNo\":\"INV-42\"}", affects: ["Order"] },
      affected: { objects: [order], objectTypes: ["Order"] },
    });
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      id: "parse-invoice",
      parameters: { order_id: "00123" },
      readOnlyParameters: ["order_id"],
      values: {
        primary_doc: JSON.stringify({ name: "invoice.pdf", size: pdfBytes.length, mime: "application/pdf" }),
        attachment: "",
        note: "check",
      },
    });
    const body = sent[1]?.init.body as FormData;
    expect(body.get("id")).toBe("parse-invoice");
    expect(JSON.parse(String(body.get("fileMap")))).toEqual({ primary_doc: 0 });
    const files = body.getAll("file");
    expect(files).toHaveLength(1);
    const uploaded = files[0] as File;
    expect(uploaded.name).toBe("invoice.pdf");
    expect(Buffer.from(await uploaded.arrayBuffer())).toEqual(pdfBytes);
  });
});
