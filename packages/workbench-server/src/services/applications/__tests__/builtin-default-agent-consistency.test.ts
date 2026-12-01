import { describe, expect, it } from "vitest";
import { presetAgents } from "../../assistant/preset-definitions";
import { workbenchApplications } from "../builtins";

/*
 * Built-in registration self-consistency (overall design's ruling in #671): an entry's explicitly registered preset
 * default agent must be admissible in the entry's own application — the host application's own preset, or a platform
 * preset only when the application admits platform agents in chat. A registration violating this fails on the page as
 * a 500 at runtime; here it fails as a red test at the registration's own place instead.
 */
describe("built-in applications register admissible preset default agents", () => {
  const cases = workbenchApplications.flatMap(application =>
    (application.declaration.panelUses ?? [])
      .filter(entry => "defaultAgent" in entry && entry.defaultAgent?.kind === "preset")
      .map(entry => ({ application, entry })),
  );

  it("every registered preset kind is a preset the platform installs", () => {
    for (const { application, entry } of cases) {
      const agentKind = (entry as { defaultAgent: { kind: "preset"; agentKind: string } }).defaultAgent.agentKind;
      expect(
        presetAgents.some(preset => preset.kind === agentKind),
        `${application.id}/${entry.id} registers unknown preset ${agentKind}`,
      ).toBe(true);
    }
  });

  it("every registered preset default is admissible in its entry's application", () => {
    for (const { application, entry } of cases) {
      const agentKind = (entry as { defaultAgent: { kind: "preset"; agentKind: string } }).defaultAgent.agentKind;
      const preset = presetAgents.find(candidate => candidate.kind === agentKind)!;
      const includesPlatform = application.declaration.includePlatformAgentsInChat !== false;
      const admissible = preset.applicationId === application.id
        || (includesPlatform && preset.applicationId === "agents");
      expect(
        admissible,
        `${application.id}/${entry.id} registers ${agentKind} of application ${preset.applicationId}`
          + (includesPlatform ? "" : `, but ${application.id} excludes platform agents`),
      ).toBe(true);
    }
  });
});
