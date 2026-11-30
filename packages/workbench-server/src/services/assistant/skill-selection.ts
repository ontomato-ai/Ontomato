import { runtimeSkillKey, type RuntimeSkillRef } from "@ontomato/contracts/agent-runtime-skills";
import { isAppBuilderKind } from "../app-builder/definition";

/** Configured skills and the app builder's shared query guide, deduplicated by runtime identity. */
export function configuredAssistantSkills(
  agent: { kind: string; skills: readonly RuntimeSkillRef[] },
): RuntimeSkillRef[] {
  const skills = new Map(agent.skills.map(ref => [runtimeSkillKey(ref), ref]));
  if (isAppBuilderKind(agent.kind)) {
    const querySkill = { namespace: { kind: "provider", provider: "ontology" }, name: "ontology-query" } as const;
    const key = runtimeSkillKey(querySkill);
    if (!skills.has(key)) skills.set(key, querySkill);
  }
  return [...skills.values()];
}
