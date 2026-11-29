import type { ModelProvider } from "@ontomato/contracts/model-settings";
import {
  compatibleProvider, getWire, listWires, lookupModel, reasoningLevels,
  type Capability, type Endpoint, type ReasoningLevel, type WireMode, type WireRef,
} from "@ontomato/model-directory";

const strengths = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type { ReasoningLevel };
export type ReasoningSelection = "default" | ReasoningLevel;

export interface ModelReasoningOverrides {
  capabilities?: Capability[];
  reasoningWire?: WireRef;
  reasoningLevels?: ReasoningLevel[];
}

type EndpointPlan =
  | { kind: "omit" }
  | { kind: "standard"; selected: ReasoningLevel; actual: ReasoningLevel; levels: ReasoningLevel[] }
  | { kind: "wire"; selected: ReasoningLevel; actual: ReasoningLevel; mode: WireMode }
  | { selected: ReasoningLevel; actual: null; error: string };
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

function canEncodeLevel(level: ReasoningLevel, wire: { off?: WireMode; effort?: WireMode } | undefined): boolean {
  return level === "none" ? wire?.off !== undefined : Boolean(wire?.effort?.operations.some(operation =>
    operation.value.source === "effort" || operation.value.source === "budget"));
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
    const baseline = directory.endpoints[endpoint];
    const { controls } = baseline;
    const effort = controls.find(control => control.kind === "effort");
    const budget = controls.find(control => control.kind === "budget");
    const toggle = controls.some(control => control.kind === "toggle");
    const endpointWire = manual ? manual.byEndpoint[endpoint] : baseline.wire;
    const off = endpointWire?.off;
    const mapped = endpointWire?.effort;
    const mode = mapped?.budget && budget
      ? { ...mapped, budget: { ...mapped.budget, min: Math.max(mapped.budget.min ?? 0, budget.min), max: budget.max } }
      : mapped;
    const directoryLevels = reasoningLevels.filter(level => level === "none"
      ? Boolean(effort?.values.includes("none") || toggle)
      : Boolean(effort?.values.includes(level) || (!effort && budget && baseline.wire.effort?.operations
        .some(operation => operation.value.source === "budget"))));
    const requestedLevels = overrides.reasoningLevels ?? directoryLevels;
    const levels = !wireError && capabilities.includes("reasoning")
      ? reasoningLevels.filter(level => requestedLevels.includes(level) && canEncodeLevel(level, endpointWire))
      : [];
    return { endpoint, directoryLevels, levels, off, mode };
  });

  const directoryReasoningLevels = directory.capabilities.includes("reasoning")
    ? reasoningLevels.filter(level => endpointDetails.some(({ endpoint, directoryLevels }) =>
      directoryLevels.includes(level) && canEncodeLevel(level, directory.endpoints[endpoint].wire)))
    : [];
  const directoryWires = reachable.map(endpoint => directory.endpoints[endpoint]);
  const directoryWireFields = [...new Set(directoryWires.flatMap(({ wire }) =>
    [...(wire.off?.operations ?? []), ...(wire.effort?.operations ?? [])].map(operation => operation.target)))];
  const ref = directoryWires[0]?.wireRef;
  const option = ref && getWire(ref);
  const directoryWire = {
    fields: directoryWireFields,
    ...(option && directoryWires.every(source => source.wireRef === ref)
      && reachable.every(endpoint => option.endpoints.includes(endpoint)) && { ref }),
  };

  return {
    match: directory.match, providerId: directory.providerId, modelId: directory.modelId,
    directoryCapabilities: directory.capabilities, directoryReasoningLevels, directoryWire, capabilities, overrides, wireError,
    wireOptions: listWires(reachable),
    endpoints: endpointDetails,
    levels: reasoningLevels.filter(level => endpointDetails.some(row => row.levels.includes(level))),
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
      reasoning_plan[endpoint] = { selected, actual: null, error: `${endpoint} cannot express reasoning level ${selected}` };
      continue;
    }
    const selectedMode = (actual === "none" ? off : mode)!;
    reasoning_plan[endpoint] = overrides.reasoningWire === undefined && useStandard(provider, endpoint, selectedMode, actual)
      ? { kind: "standard", selected, actual, levels }
      : { kind: "wire", selected, actual, mode: selectedMode };
  }
  return { ...description, reasoning_plan };
}
