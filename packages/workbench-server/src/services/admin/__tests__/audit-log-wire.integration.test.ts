import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { AUDIT_LOG, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { panelReadResultSchemas } from "@ontomato/contracts/panel-operations";
import type { PanelRecord, PanelRecordQuery } from "@ontomato/contracts/panel-projection";

const fixture = process.env.AUDIT_LOG_CONTRACT_OUTPUT;
if (!fixture) throw new Error("Set AUDIT_LOG_CONTRACT_OUTPUT to the file AuditLogPanelContractTest writes");

it("accepts both Java audit replies under the declared read contracts", () => {
  const answers: { type: string; name: string; payload: unknown }[] = JSON.parse(readFileSync(fixture, "utf8"));
  const reads = platformObjectTypes[AUDIT_LOG].reads!;
  expect(answers.map(answer => answer.name).sort()).toEqual(Object.keys(reads).sort());
  const payloads = new Map(answers.map(({ type, name, payload }) => {
    expect(type).toBe(AUDIT_LOG);
    return [name, panelReadResultSchemas[reads[name].result as keyof typeof panelReadResultSchemas].parse(payload)];
  }));
  const page = payloads.get("query") as PanelRecordQuery;
  const detail = payloads.get("record") as PanelRecord;
  expect(page.total).toBe(2);
  const { parameters, ...rowFields } = detail.fields;
  expect(parameters).toBe('{"source":"test"}');
  expect(page.rows[0].fields).toEqual(rowFields);
  expect(detail).toMatchObject({
    primaryKey: "audit-17",
    label: "audit-17",
    fieldLabels: { business: expect.stringMatching(/^ja:/) },
    fields: {
      business: expect.stringMatching(/^ja:/),
      operation: expect.stringMatching(/^ja:/),
      description: "",
      userId: "",
      userName: "",
      byAi: "false",
      operateTime: "1970-01-01T00:00:01.000Z",
    },
    tones: { business: "default", operation: "info" },
  });
});
