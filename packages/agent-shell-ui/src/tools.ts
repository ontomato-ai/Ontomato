import type { Component } from "vue";
import type { ProcessStepView, ShellLabels, StepActivity, ToolRendererOverride } from "./types";

/** Host override for a step: skill name first, then tool name; null means the shell default. */
export function resolveToolRenderer(
  step: Pick<ProcessStepView, "toolName" | "skill">,
  overrides: readonly ToolRendererOverride[],
): Component | null {
  if (step.skill) {
    const bySkill = overrides.find((entry) => entry.skills?.includes(step.skill!));
    if (bySkill) return bySkill.component;
  }
  return overrides.find((entry) => entry.tools?.includes(step.toolName))?.component ?? null;
}

type ActivityStep = Pick<ProcessStepView, "toolName" | "skill" | "activity">;

type ActivityLabels = Pick<
  ShellLabels,
  | "toolRead" | "toolWrite" | "toolEdit" | "toolBash" | "toolSkill"
  | "activitySchema" | "activityValues" | "activityQuery" | "activityKnowledge"
  | "activityDataset" | "activityCompute"
>;

/** The phrase for an activity; "other" has none and uses the tool's own name. */
export function activityLabel(activity: StepActivity, labels: ActivityLabels): string {
  return {
    read: labels.toolRead,
    write: labels.toolWrite,
    edit: labels.toolEdit,
    run: labels.toolBash,
    skill: labels.toolSkill,
    other: "",
    schema: labels.activitySchema,
    values: labels.activityValues,
    query: labels.activityQuery,
    knowledge: labels.activityKnowledge,
    dataset: labels.activityDataset,
    compute: labels.activityCompute,
  }[activity];
}

/** One line for a finished group of steps: the distinct actions in order, e.g. "Inspect ontology · Run query". */
export function activitySummary(
  steps: (ActivityStep & Pick<ProcessStepView, "kind">)[],
  labels: ActivityLabels,
): string {
  const phrases: string[] = [];
  for (const step of steps) {
    if (step.kind !== "tool") continue;
    const { activity } = step;
    const phrase = activity === "other" ? step.toolName : activityLabel(activity, labels);
    if (phrase && !phrases.includes(phrase)) phrases.push(phrase);
  }
  return phrases.join(" · ");
}

/** How the default view names a step: a verb, its main subject and secondary detail. */
export function describeTool(
  step: ActivityStep & Pick<ProcessStepView, "text">,
  labels: ActivityLabels,
): { verb: string; subject: string; detail: string } {
  const { activity } = step;
  if (activity === "other") return { verb: step.toolName, subject: "", detail: step.text };
  const verb = activityLabel(activity, labels);
  if (activity === "read" || activity === "write" || activity === "edit") return { verb, subject: step.text, detail: "" };
  if (activity === "skill") return { verb, subject: step.skill ?? "", detail: step.text };
  return { verb, subject: "", detail: step.text };
}
