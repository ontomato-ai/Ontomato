import { expect, it } from "vitest";
import { runtimeAgentDefinitionSchema } from "@ontomato/contracts/agent-runtime";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { runDefinition } from "../runtime";

configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { messages: en, ...enLocaleMeta } } });

it("hands the agent's reasoning level to the runtime with its model, and sends none it does not have", () => {
  const thinking = runDefinition("Prompt", { modelId: "deepseek-flash", reasoningLevel: "low" }, [], "en");
  expect(runtimeAgentDefinitionSchema.parse(thinking)).toMatchObject({ modelId: "deepseek-flash", reasoningLevel: "low" });
  const following = runDefinition("Prompt", { modelId: null }, [], "en");
  expect(runtimeAgentDefinitionSchema.parse(following).modelId).toBeNull();
  expect(following).not.toHaveProperty("reasoningLevel");
});
