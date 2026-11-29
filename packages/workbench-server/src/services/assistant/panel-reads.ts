import { modelNameSchema } from "@ontomato/contracts/model-settings";
import { type PanelOption } from "@ontomato/contracts/panel-projection";
import { MODEL_OPTION } from "@ontomato/contracts/platform-object-types";
import { tForLocale } from "../../i18n";
import { presentedRegisteredDataRead, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { presentDomainModelOptions, readDomainModelOptions } from "./model-panel-form";

function resolveModelChoices(options: readonly PanelOption[], values: readonly unknown[], locale?: string) {
  const byValue = new Map(options.map(option => [option.value, option]));
  return { options: values.map((value): PanelOption => {
    if (value === null) return byValue.get(null)!;
    const ref = modelNameSchema.parse(value);
    return byValue.get(ref) ?? {
      primaryKey: ref, value: ref, label: ref, unavailable: { reason: tForLocale(locale, "panels.agentOptions.unavailable") },
    };
  }) };
}

export function createModelOptionPanelReadPresenter(locale?: string) {
  return {
    options(payload: unknown) { return { options: presentDomainModelOptions(payload, locale) }; },
    resolve(payload: unknown, { values }: { values?: unknown }) {
      return resolveModelChoices(presentDomainModelOptions(payload, locale), values as readonly unknown[], locale);
    },
  };
}

export const assistantDataReadRegistrations: RegisteredDataReadRegistration[] = [
  presentedRegisteredDataRead(MODEL_OPTION, "options", createModelOptionPanelReadPresenter),
  presentedRegisteredDataRead(MODEL_OPTION, "resolve", createModelOptionPanelReadPresenter),
];
