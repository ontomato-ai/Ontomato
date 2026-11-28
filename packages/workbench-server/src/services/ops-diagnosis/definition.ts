import type { RuntimeSkillRef } from "@ontomato/contracts/agent-runtime-skills";
import { OPS_DIAGNOSIS_KIND } from "@ontomato/contracts/ops-diagnosis";
import { PAGE_OPERATOR_SKILL } from "../assistant/page-operator";

export { OPS_DIAGNOSIS_KIND };
export function isOpsDiagnosisKind(kind: string) { return kind === OPS_DIAGNOSIS_KIND; }
export const OPS_DIAGNOSIS_SKILL: RuntimeSkillRef = {
  namespace: { kind: "provider", provider: "workbench" }, name: "ops-diagnosis",
};
export const OPS_DIAGNOSIS = {
  kind: OPS_DIAGNOSIS_KIND,
  applicationId: "operations",
  name: "Operations diagnosis",
  description: "Read evidence and diagnose faults",
  icon: "wrench",
  skills: [OPS_DIAGNOSIS_SKILL, PAGE_OPERATOR_SKILL],
};
