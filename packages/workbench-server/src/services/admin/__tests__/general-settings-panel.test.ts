import { describe, expect, it, vi } from "vitest";
import { panelHumanOperationDispatchResponseSchema } from "@ontomato/contracts/panel-agent";
import { GENERAL_SETTINGS } from "@ontomato/contracts/platform-object-types";
import { generalSettingsOperations, saveGeneralSettings } from "../general-settings-panel";

const operation = generalSettingsOperations[0];
const target = { kind: "object", objectType: GENERAL_SETTINGS, primaryKey: "general" } as const;
const actor = { owner: { userId: "reader", domainId: "settings-domain" }, credentials: { token: "test-token", locale: "en" } };
const message = "Enter a valid setting value.";

describe("GeneralSettings.save", () => {
  it.each([
    [{ unknown: 1 }, "/unknown", "invalid_format"],
    [{ knowledgeMaxResult: "10" }, "/knowledgeMaxResult", "invalid_number"],
    [{ knowledgeMaxResult: 0 }, "/knowledgeMaxResult", "invalid_number"],
    [{ lang: "" }, "/lang", "invalid_option"],
  ] as const)("forwards %j and keeps the owner's field refusal", async (values, field, code) => {
    const errors = [{ field, code, message }];
    const receipt = { success: false, status: 400, code: "INVALID_GENERAL_SETTING", message, errors };
    const request = vi.fn().mockImplementation(async () => Response.json(receipt));
    const host = { initiator: actor, executor: actor, request, requestWorkbench: vi.fn() };
    const input = { values, submittedFields: [field] };
    expect(operation.inputSchema.parse(input)).toEqual(input);

    const outcome = await operation.execute(host, target, input);
    expect(request).toHaveBeenCalledWith("/api/data-query/businessConfig/saveGeneral", expect.objectContaining({
      method: "POST", body: JSON.stringify(input),
    }));
    expect(panelHumanOperationDispatchResponseSchema.parse({
      kind: "dispatched", intentId: "00000000-0000-4000-8000-000000000001", outcome,
    })).toMatchObject({
      outcome: { kind: "refusal", code: "INVALID_GENERAL_SETTING", message, errors },
    });
    await expect(saveGeneralSettings(host, { values }, true)).rejects.toMatchObject({
      status: 400, code: "INVALID_REQUEST", details: errors,
    });
  });

  it("uses the owner form's body schema for the operation description", () => {
    const bodySchema = { type: "object", properties: { ownerField: { type: "integer", minimum: 2 } } };
    expect(operation.inputForm.schema([{
      status: "ready",
      payload: { values: {}, errors: [], fields: [], save: { method: "POST", path: "/api/system-config/general", bodySchema } },
    }])).toMatchObject({ properties: { values: bodySchema, submittedFields: { type: "array" } } });
  });
});
