import assert from "node:assert/strict";
import test from "node:test";
import { actionDefinitionSchema, actionExplanationSchema, type ActionCodeSegment } from "./action-panel";
import { annotatedCodeSchema } from "./annotated-code";
import { panelReadResultSchemas } from "./panel-operations";
import { ACTION, FUNCTION, METRIC_VIEW, platformObjectTypes } from "./platform-object-types";

const segment = (kind: string, extra: object = {}) => ({
  id: `s-${kind}`, kind, kindLabel: kind.toLowerCase(), title: kind, codeRange: { start: 1, end: 2 }, ...extra,
});

test("an action explanation names every nested segment's kind and allows an unexplained saved action", () => {
  const explanation = {
    code: "# ontomato-python:2", codeHash: "a".repeat(64), explanationVersion: 3,
    codeSegments: [
      segment("TRY_CATCH", {
        trySegs: [segment("UPDATE_OBJECT", { class: "Order", assignments: [{ field: "status", valueFrom: "approved" }] })],
        catchs: [{ error: "any", segs: [segment("ERROR_HANDLING")] }],
      }),
      segment("BRANCH", { branchArms: [{ condition: "open", segs: [segment("LOOP", { segs: [segment("QUERY")] })] }] }),
    ],
    businessMeaning: { operations: ["Approve the order"], negativeEffect: "" },
  };
  assert.deepEqual(actionExplanationSchema.parse(explanation), explanation);
  assert.deepEqual(actionExplanationSchema.parse({ codeSegments: [] }), { codeSegments: [] });

  const unlabelled = structuredClone(explanation) as unknown as { codeSegments: ActionCodeSegment[] };
  delete (unlabelled.codeSegments[1].branchArms![0].segs[0].segs![0] as Partial<ActionCodeSegment>).kindLabel;
  assert.equal(actionExplanationSchema.safeParse(unlabelled).success, false);
  assert.equal(actionExplanationSchema.safeParse({ codeSegments: [segment("GUESS")] }).success, false);
});

test("an action definition is the owner's derived description, header only without a function", () => {
  const header = {
    version: 1, source: "DERIVED", verified: false, name: "Approve order", description: null, codeHash: null,
    explanationVersion: null,
  };
  assert.deepEqual(actionDefinitionSchema.parse(header), header);
  const derived = {
    ...header,
    declaredTarget: { className: "Order", keyParameter: "order_id" },
    execution: { kind: "FUNCTION", operation: "OPERATION_WRITE" },
    parameters: [{ name: "order_id", type: "STRING", description: "Order key", sample: "00123", objectTypes: ["Order"], required: null, constraints: null }],
    returnDef: { isVoid: true, classNames: null, outKeyRefs: null },
    submissionCriteria: {
      conditions: [{ objectParameter: "order_id", className: "Order", field: "status", operator: "=", value: "open", message: "Still open" }],
      source: "GENERATED", verified: false,
    },
    effects: [{ kind: "UPDATE_OBJECT", kindLabel: "Update object", className: "Order", objectIdFrom: "order_id" }],
    affects: ["Order"], reads: [{ className: "Order" }], objects: ["Order"],
    target: { objectType: "Order", operation: "UPDATE_OBJECT" },
    businessMeaning: { operations: ["Approve the order"], negativeEffect: "" },
  };
  assert.deepEqual(actionDefinitionSchema.parse(derived), derived);
  assert.equal(actionDefinitionSchema.safeParse({ ...derived, effects: [{ kind: "UPDATE_OBJECT", className: "Order" }] }).success, false);
  assert.equal(actionDefinitionSchema.safeParse({ ...header, verified: true }).success, false);
});

test("the action type declares its new-action form, definition and explanation reads", () => {
  const reads = platformObjectTypes[ACTION].reads!;
  assert.deepEqual(reads.createForm, {
    source: "type", parameterMode: "fixed", params: { values: "panelFormValues", changedField: "changedField" }, result: "panelFormDescription",
  });
  assert.deepEqual(reads.definition, { source: "object", parameterMode: "fixed", params: {}, result: "platform:Action/Definition" });
  assert.deepEqual(reads.explanation, { source: "object", parameterMode: "fixed", params: {}, result: "platform:Action/Explanation" });
  assert.deepEqual(reads.derivedSummary, { source: "object", parameterMode: "fixed", params: {}, result: "panelRecord" });
  assert.deepEqual(reads.derivedEffects, { source: "object", parameterMode: "fixed", params: {}, result: "panelRecordList" });
  assert.deepEqual(reads.derivedParameters, { source: "object", parameterMode: "fixed", params: {}, result: "panelRecordList" });
  assert.deepEqual(reads.derivedConditions, { source: "object", parameterMode: "fixed", params: {}, result: "panelRecordList" });
  assert.deepEqual(reads.annotatedExplanation, { source: "object", parameterMode: "fixed", params: {}, result: "platform:Action/AnnotatedCode" });
  assert.deepEqual(platformObjectTypes[FUNCTION].reads!.annotatedExplanation, {
    source: "object", parameterMode: "fixed", params: {}, result: "platform:Action/AnnotatedCode",
  });
  assert.deepEqual(platformObjectTypes[METRIC_VIEW].reads!.annotatedExplanation, {
    source: "object", parameterMode: "fixed", params: {}, result: "platform:Action/AnnotatedCode",
  });
});

test("multi-file explanations and output column lineage validate on both actionExplanationSchema and annotatedCodeSchema", () => {
  const outputColumns = [
    {
      key: "headcount",
      label: "Headcount",
      transform: "COUNT(DISTINCT person.id)",
      sources: [
        { className: "person", attrName: "id", use: "aggregate" as const },
        { className: "org", attrName: "dept_sort_name", use: "group" as const },
      ],
    },
  ];
  const files = [
    { path: "main.py", content: "# ontomato-python:2\nprint(1)", language: "python" },
    { path: "query.json", content: "{\"answer\":{}}", language: "json" },
  ];
  const parsedExplanation = actionExplanationSchema.parse({
    files,
    codeSegments: [segment("QUERY", { file: "query.json" })],
    outputColumns,
  });
  assert.equal(parsedExplanation.files?.length, 2);
  assert.equal(parsedExplanation.codeSegments[0]?.file, "query.json");
  assert.deepEqual(parsedExplanation.outputColumns, outputColumns);

  const parsedAnnotated = annotatedCodeSchema.parse({
    language: "python",
    files,
    segments: [{
      id: "seg-1",
      file: "query.json",
      kind: "QUERY",
      kindLabel: "Query",
      title: "Read person count",
      lineRange: { start: 1, end: 1 },
    }],
    outputColumns,
  });
  assert.deepEqual(parsedAnnotated.outputColumns, outputColumns);
  assert.equal(annotatedCodeSchema.safeParse({
    segments: [],
    outputColumns: [{ key: "x", sources: [{ className: "person", attrName: "id", use: "unknown" }] }],
  }).success, false);
});
