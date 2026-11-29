import type { ModelProvider } from "@ontomato/contracts/model-settings";
import {
  compatibleProvider, getWire, httpMode, listWires, lookupModel,
  type Capability, type Endpoint, type WireRef,
} from "@ontomato/model-directory";

const strengths = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const productLevels = ["none", ...strengths] as const;
export type ReasoningLevel = typeof productLevels[number];
export type ReasoningSelection = "default" | ReasoningLevel;

export interface ModelReasoningOverrides {
  capabilities?: Capability[];
  reasoningWire?: WireRef;
  reasoningLevels?: ReasoningLevel[];
}

type WireMode = NonNullable<ReturnType<typeof httpMode>>;
type EndpointPlan =
  | { kind: "omit" }
  | { kind: "standard"; selected: ReasoningLevel; actual: ReasoningLevel; levels: ReasoningLevel[] }
  | { kind: "wire"; selected: ReasoningLevel; actual: ReasoningLevel; mode: WireMode }
  | { error: string };
export type ReasoningPlan = Partial<Record<Endpoint, EndpointPlan>>;

const providerIds = { azure: "azure-openai", bigmodel: "zhipu", volcengine: "doubao" } as const;
const chat = "openai-chat-completions";
const responses = "openai-responses";

function reachableEndpoints(provider: ModelProvider, upstreamId: string): Endpoint[] {
  switch (provider) {
    case "anthropic": return ["anthropic-messages"];
    case "gemini": return ["google-generate-content"];
    case "openai": return upstreamId.startsWith("chat_completions/") ? [chat] : [chat, responses];
    case "azure":
    case "bigmodel":
    case "volcengine": return [chat, responses];
    default: return [chat];
  }
}

function closest(selected: ReasoningLevel, levels: ReasoningLevel[]): ReasoningLevel | undefined {
  if (selected === "none") return levels.includes("none") ? "none" : undefined;
  const index = strengths.indexOf(selected);
  return [...strengths].filter(level => levels.includes(level))
    .sort((a, b) => Math.abs(strengths.indexOf(a) - index) - Math.abs(strengths.indexOf(b) - index))[0];
}

function useStandard(provider: ModelProvider, endpoint: Endpoint, mode: WireMode, actual: ReasoningLevel) {
  switch (provider) {
    case "openai":
    case "azure":
    case "deepseek": return true;
    case "bigmodel": return !mode.operations.some(operation => operation.target === "thinking.type");
    case "anthropic":
      return actual !== "none" || mode.operations.some(operation =>
        operation.target === "thinking.type" && operation.value.source === "literal"
        && operation.value.value === "disabled");
    case "gemini": return endpoint === "google-generate-content";
    default: return false;
  }
}

export class MissingReasoningWire extends Error {
  constructor(readonly ref: WireRef) {
    super(`Reasoning wire ${ref} no longer exists in the model directory. Select another wire or follow the directory.`);
  }
}

export function describeModelReasoning(
  provider: ModelProvider, apiBase: string | undefined, upstreamId: string, overrides: ModelReasoningOverrides = {},
) {
  const providerId = provider === "custom_openai"
    ? (apiBase === undefined ? undefined : compatibleProvider(apiBase))
    : (providerIds[provider as keyof typeof providerIds] ?? provider);
  const directory = lookupModel(providerId, upstreamId);
  const capabilities = overrides.capabilities ?? directory.capabilities;
  const reachable = reachableEndpoints(provider, upstreamId);
  const manual = overrides.reasoningWire === undefined ? undefined : getWire(overrides.reasoningWire);
  const wireError = overrides.reasoningWire !== undefined && manual === undefined
    ? new MissingReasoningWire(overrides.reasoningWire) : undefined;

  const endpointDetails = reachable.map(endpoint => {
    const baseline = directory.endpoint(endpoint);
    const controls = baseline.support.controls ?? [];
    const effort = controls.find(control => control.kind === "effort");
    const budget = controls.find(control => control.kind === "budget");
    const toggle = controls.some(control => control.kind === "toggle");
    const endpointWire = manual
      ? (manual.endpoints.includes(endpoint) ? manual.wire : undefined)
      : baseline.wire;
    const off = httpMode(endpoint, endpointWire?.off);
    const mapped = httpMode(endpoint, endpointWire?.effort);
    const mode = mapped && "budget" in mapped && mapped.budget && budget
      ? { ...mapped, budget: { ...mapped.budget, min: Math.max(mapped.budget.min ?? 0, budget.min), max: budget.max } }
      : mapped;
    const canSetEffort = mode?.operations.some(operation => operation.value.source === "effort"
      || operation.value.source === "budget");
    const directoryLevels = productLevels.filter(level => level === "none"
      ? Boolean(off && (effort?.values.includes("none") || toggle))
      : Boolean(canSetEffort && (effort?.values.includes(level) || (!effort && budget && mode?.operations
        .some(operation => operation.value.source === "budget")))));
    const levels = !wireError && capabilities.includes("reasoning")
      ? productLevels.filter(level => {
        if (overrides.reasoningLevels === undefined) return directoryLevels.includes(level);
        if (!overrides.reasoningLevels.includes(level)) return false;
        return level === "none" ? Boolean(off) : Boolean(canSetEffort);
      })
      : [];
    return { endpoint, directoryLevels, levels, off, mode };
  });

  return {
    match: directory.match, providerId: directory.providerId, modelId: directory.modelId,
    directoryCapabilities: directory.capabilities, capabilities, overrides, wireError,
    wireOptions: listWires(reachable),
    endpoints: endpointDetails,
    levels: productLevels.filter(level => endpointDetails.some(row => row.levels.includes(level))),
  };
}

export function resolveModelReasoning(
  provider: ModelProvider, apiBase: string | undefined, upstreamId: string,
  overrides: ModelReasoningOverrides, selected: ReasoningSelection,
) {
  const description = describeModelReasoning(provider, apiBase, upstreamId, overrides);
  if (description.wireError) throw description.wireError;
  const reasoning_plan: ReasoningPlan = {};
  for (const { endpoint, levels, off, mode } of description.endpoints) {
    if (selected === "default") {
      reasoning_plan[endpoint] = { kind: "omit" };
      continue;
    }
    const actual = closest(selected, levels);
    if (!actual) {
      reasoning_plan[endpoint] = { error: `${endpoint} cannot express reasoning level ${selected}` };
      continue;
    }
    const selectedMode = (actual === "none" ? off : mode)!;
    reasoning_plan[endpoint] = overrides.reasoningWire === undefined && useStandard(provider, endpoint, selectedMode, actual)
      ? { kind: "standard", selected, actual, levels }
      : { kind: "wire", selected, actual, mode: selectedMode };
  }
  return { ...description, reasoning_plan };
}
