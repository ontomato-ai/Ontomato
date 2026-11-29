import {
  REASONING_FORMAT_PROFILES,
  inferReasoningControls,
  inferReasoningMembership,
  lookupRegistryModel,
  selectFormatWire,
  type ReasoningWireMode as CherryWireMode,
  type ReasoningWireProfile,
  type ReasoningWireTarget,
} from "@cherrystudio/provider-registry";
import { bundledModels } from "@cherrystudio/provider-registry/data/models";
import { bundledProviderModels } from "@cherrystudio/provider-registry/data/provider-models";
import { bundledProviders } from "@cherrystudio/provider-registry/data/providers";

const formats = {
  "openai-chat-completions": "openai-chat",
  "openai-responses": "openai-responses",
  "anthropic-messages": "anthropic",
  "google-generate-content": "gemini",
} as const;

export type Endpoint = keyof typeof formats;
export type WireRef = string;
export type Capability = "vision" | "reasoning" | "toolUse";
export const reasoningLevels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = typeof reasoningLevels[number];

export type WireValue =
  | { source: "literal"; value: string | number | boolean }
  | { source: "effort" }
  | { source: "budget" };

export interface WireBudget {
  min?: number;
  max?: number;
  clampToMaxTokens?: boolean;
  missing: { type: "omit-mode" } | { type: "omit-value" } | { type: "fallback"; value: number };
}

export interface WireMode {
  operations: { target: string; value: WireValue }[];
  effortMap?: Partial<Record<ReasoningLevel, string>>;
  budget?: WireBudget;
}

interface EndpointWire {
  off?: WireMode;
  effort?: WireMode;
}

export type ReasoningControl =
  | { kind: "effort"; values: ReasoningLevel[] }
  | { kind: "budget"; min: number; max: number }
  | { kind: "toggle" };

export interface DirectoryEndpoint {
  controls: ReasoningControl[];
  wire: EndpointWire;
  wireRef?: WireRef;
}

export interface DirectoryModel {
  match: "exact" | "family" | "unmatched";
  providerId?: string;
  modelId?: string;
  capabilities: Capability[];
  endpoints: Record<Endpoint, DirectoryEndpoint>;
}

export interface WireDescription {
  ref: WireRef;
  provider?: string;
  endpoints: Endpoint[];
  fields: string[];
}

const endpoints = Object.keys(formats) as Endpoint[];
const models = [...bundledModels.models];
const overrides = [...bundledProviderModels.overrides];
const providers = bundledProviders.providers;
type ReasoningProfile = NonNullable<ReturnType<typeof lookupRegistryModel>["presetModel"]>["reasoning"];

function normalizedUrl(value: string) {
  const url = new URL(value);
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href;
}

export function compatibleProvider(apiBase: string): string | undefined {
  const address = normalizedUrl(apiBase);
  return providers.find(provider => endpoints
    .filter(endpoint => formats[endpoint].startsWith("openai"))
    .some(endpoint => {
      const baseUrl = provider.endpointConfigs?.[endpoint]?.baseUrl;
      return baseUrl && normalizedUrl(baseUrl) === address;
    }))?.id;
}

function modelWireRef(row: { providerId: string; modelId: string; apiModelId?: string }, endpoint: Endpoint): WireRef {
  const rowId = [row.modelId, row.apiModelId ?? ""].map(encodeURIComponent).join("/");
  return `model/${row.providerId}/${rowId}/${endpoint}`;
}

export function lookupModel(providerId: string | undefined, upstreamId: string): DirectoryModel {
  const { presetModel, registryOverride } = providerId
    ? lookupRegistryModel(models, overrides, providerId, upstreamId)
    : { presetModel: null, registryOverride: null };
  const provider = providers.find(row => row.id === providerId);
  const family = !presetModel && inferReasoningMembership(upstreamId);
  const reasoning: ReasoningProfile = presetModel?.reasoning
    ?? (family ? { controls: inferReasoningControls(upstreamId) } : undefined);
  const catalogCapabilities = new Set(presetModel?.capabilities);
  for (const capability of registryOverride?.capabilities?.add ?? []) catalogCapabilities.add(capability);
  for (const capability of registryOverride?.capabilities?.remove ?? []) catalogCapabilities.delete(capability);
  const capabilities: Capability[] = [];
  if (presetModel?.inputModalities?.includes("image") || catalogCapabilities.has("image-recognition"))
    capabilities.push("vision");
  if (catalogCapabilities.has("function-call")) capabilities.push("toolUse");
  if (catalogCapabilities.has("reasoning") || reasoning
    || Object.values(registryOverride?.reasoningContracts ?? {}).some(contract => contract.support))
    capabilities.push("reasoning");

  const endpointDescriptions = Object.fromEntries(endpoints.map(endpoint => {
    const config = provider?.endpointConfigs?.[endpoint]?.reasoningFormat;
    const contract = registryOverride?.reasoningContracts?.[endpoint];
    const support = { ...reasoning, ...contract?.support };
    const format = config?.type ?? formats[endpoint];
    const profile = REASONING_FORMAT_PROFILES[format];
    const wire = contract?.wire ?? config?.wire ?? selectFormatWire(profile, reasoning?.wireDialect);
    const variant = globalVariants.find(key => profile[key] === wire);
    const wireRef = contract?.wire
      ? modelWireRef(registryOverride!, endpoint)
      : config?.wire
        ? `provider/${provider!.id}/${endpoint}`
        : variant && `format/${format}/${variant}`;
    const controls = (support.controls ?? []).map((control): ReasoningControl => {
      switch (control.kind) {
        case "effort": return { kind: "effort", values: reasoningLevels.filter(level => control.values.includes(level)) };
        case "budget": return { kind: "budget", min: control.min, max: control.max };
        case "toggle": return { kind: "toggle" };
      }
    });
    return [endpoint, { controls, wire: endpointWire(endpoint, wire), wireRef }];
  })) as Record<Endpoint, DirectoryEndpoint>;
  return {
    match: presetModel || registryOverride ? "exact" : family ? "family" : "unmatched",
    providerId,
    modelId: presetModel?.id ?? registryOverride?.modelId,
    capabilities,
    endpoints: endpointDescriptions,
  };
}

const chatTargets = new Set<ReasoningWireTarget>([
  "reasoning_effort", "thinking.type", "thinking.budget_tokens", "enable_thinking",
  "thinking_budget", "incremental_output", "disable_reasoning", "reasoning_budget",
  "chat_template_kwargs.enable_thinking", "chat_template_kwargs.thinking",
  "chat_template_kwargs.thinking_mode", "chat_template_kwargs.thinking_budget",
  "extra_body.google.thinking_config.thinking_budget", "extra_body.google.thinking_config.include_thoughts",
  "extra_body.thinking.type", "extra_body.thinking_budget", "extra_body.reasoning_effort",
  "reasoning.enabled", "reasoning.exclude", "reasoning.max_tokens", "think",
]);
const responsesTargets = new Set<ReasoningWireTarget>([
  "reasoning.effort", "reasoning.enabled", "reasoning.exclude", "reasoning.max_tokens", "thinking.type",
]);
const anthropicTargets: Partial<Record<ReasoningWireTarget, string>> = {
  "thinking.type": "thinking.type",
  "thinking.budget_tokens": "thinking.budget_tokens",
  "thinking.budgetTokens": "thinking.budget_tokens",
  "thinking.display": "thinking.display",
  effort: "output_config.effort",
};
const geminiTargets: Partial<Record<ReasoningWireTarget, string>> = {
  "thinkingConfig.includeThoughts": "generationConfig.thinkingConfig.includeThoughts",
  "thinkingConfig.thinkingBudget": "generationConfig.thinkingConfig.thinkingBudget",
  "thinkingConfig.thinkingLevel": "generationConfig.thinkingConfig.thinkingLevel",
};

function httpTarget(endpoint: Endpoint, target: ReasoningWireTarget): string | undefined {
  if (endpoint === "anthropic-messages") return anthropicTargets[target];
  if (endpoint === "google-generate-content") return geminiTargets[target];
  if (endpoint === "openai-responses")
    return target === "reasoningEffort" ? "reasoning.effort"
      : target === "reasoningSummary" ? "reasoning.summary"
      : responsesTargets.has(target) ? target : undefined;
  if (target === "reasoningEffort") return "reasoning_effort";
  if (chatTargets.has(target)) return target.replace(/^extra_body\./, "");
}

function httpMode(endpoint: Endpoint, mode: CherryWireMode | undefined): WireMode | undefined {
  if (!mode) return undefined;
  const operations: WireMode["operations"] = [];
  for (const { target, value } of mode.operations) {
    if (target === "sendReasoning" || value.source === "assistant-summary") continue;
    const path = httpTarget(endpoint, target);
    if (!path) return undefined;
    operations.push({
      target: path,
      value: value.source === "literal" ? { source: "literal", value: value.value } : { source: value.source },
    });
  }
  if (!operations.length) return undefined;

  const effortMap = Object.fromEntries(reasoningLevels.flatMap(level => {
    const mapped = mode.effortMap?.[level];
    return mapped === undefined ? [] : [[level, mapped]];
  }));
  const budget = "budget" in mode && mode.budget;
  return {
    operations,
    ...(Object.keys(effortMap).length && { effortMap }),
    ...(budget && { budget: {
      min: budget.min,
      clampToMaxTokens: budget.clampToMaxTokens,
      missing: budget.missing.type === "fallback"
        ? { type: "fallback", value: budget.missing.value }
        : { type: budget.missing.type },
    } }),
  };
}

function endpointWire(endpoint: Endpoint, wire: ReasoningWireProfile): EndpointWire {
  return { off: httpMode(endpoint, wire.off), effort: httpMode(endpoint, wire.effort) };
}

interface WireOption extends WireDescription {
  byEndpoint: Partial<Record<Endpoint, EndpointWire>>;
}

function option(
  ref: string, wire: ReasoningWireProfile, permitted: Endpoint[], provider?: string,
): WireOption | undefined {
  const fields = new Set<string>();
  const supported: Endpoint[] = [];
  const byEndpoint: WireOption["byEndpoint"] = {};
  for (const endpoint of permitted) {
    const mapped = endpointWire(endpoint, wire);
    if (!mapped.off && !mapped.effort || wire.off && !mapped.off || wire.effort && !mapped.effort) continue;
    supported.push(endpoint);
    byEndpoint[endpoint] = mapped;
    for (const mode of [mapped.off, mapped.effort])
      for (const operation of mode?.operations ?? []) fields.add(operation.target);
  }
  if (supported.length) return { ref, provider, endpoints: supported, fields: [...fields], byEndpoint };
}

const globalVariants = ["wire", "budgetWire", "alwaysOnWire", "betweenToolsWire"] as const;

function* directoryWires() {
  for (const [format, profile] of Object.entries(REASONING_FORMAT_PROFILES)) {
    for (const variant of globalVariants) {
      const wire = profile[variant];
      if (wire) yield option(`format/${format}/${variant}`, wire, endpoints.filter(endpoint => formats[endpoint] === format));
    }
  }
  for (const provider of providers) for (const endpoint of endpoints) {
    const wire = provider.endpointConfigs?.[endpoint]?.reasoningFormat?.wire;
    if (wire) yield option(`provider/${provider.id}/${endpoint}`, wire, [endpoint], provider.id);
  }
  for (const row of overrides) for (const endpoint of endpoints) {
    const wire = row.reasoningContracts?.[endpoint]?.wire;
    if (wire) {
      yield option(modelWireRef(row, endpoint), wire, [endpoint], row.providerId);
    }
  }
}

const wireOptions = [...directoryWires()].filter(row => row !== undefined);
export function getWire(ref: WireRef): WireOption | undefined {
  return wireOptions.find(row => row.ref === ref);
}

export function listWires(reachable: readonly Endpoint[]): WireDescription[] {
  return wireOptions.filter(row => row.endpoints.some(endpoint => reachable.includes(endpoint)))
    .map(({ ref, provider, endpoints, fields }) => ({ ref, provider, endpoints, fields }));
}
