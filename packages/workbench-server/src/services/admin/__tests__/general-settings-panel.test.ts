import { describe, expect, it, vi } from "vitest";
import { panelHumanOperationDispatchResponseSchema } from "@ontomato/contracts/panel-agent";
import { GENERAL_SETTINGS } from "@ontomato/contracts/platform-object-types";
import { configureI18n, tForLocale } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { readViaJava } from "../../product-panels/java-panel-reads";
import { generalSettingsOperations } from "../general-settings-panel";

vi.mock("../../product-panels/java-panel-reads", () => ({ readViaJava: vi.fn() }));

configureI18n({
  defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false,
  packs: { en: { messages: en, ...enLocaleMeta } },
});

describe("GeneralSettings.save", () => {
  it.each([
    [{ knowledgeMaxResult: 1 }, "/knowledgeMaxResult", "invalid_number"],
    [{ lang: "" }, "/lang", "invalid_option"],
  ] as const)("returns a dispatchable refusal for %j before writing", async (values, field, code) => {
    const actor = { owner: { userId: "reader", domainId: "settings-domain" }, credentials: { token: "test-token", locale: "en" } };
    const request = vi.fn();
    const host = { initiator: actor, executor: actor, request, requestWorkbench: vi.fn() };
    vi.mocked(readViaJava).mockResolvedValueOnce({
      viewer: actor.owner,
      results: [{
        status: "ready",
        payload: {
          values: { knowledgeMaxResult: 10, dslCookerTimeoutSeconds: 90, lang: "en" },
          fields: [{ path: "/lang", label: "Backend language", control: { kind: "select", options: [{ value: "en" }] } }],
          save: { bodySchema: { properties: {
            knowledgeMaxResult: { minimum: 2, maximum: 50 },
            dslCookerTimeoutSeconds: { minimum: 1, maximum: 1000 },
            lang: { minLength: 1 },
          } } },
        },
      }],
    });

    const outcome = await generalSettingsOperations[0].execute(host,
      { kind: "object", objectType: GENERAL_SETTINGS, primaryKey: "general" }, { values });
    const response = panelHumanOperationDispatchResponseSchema.parse({
      kind: "dispatched", intentId: "00000000-0000-4000-8000-000000000001", outcome,
    });
    const message = tForLocale(actor.credentials.locale, "panels.simplePages.invalidGeneral");
    expect(response).toMatchObject({
      outcome: { kind: "refusal", code: "INVALID_GENERAL_SETTING", message, errors: [{ field, code, message }] },
    });
    expect(request).not.toHaveBeenCalled();
  });
});
