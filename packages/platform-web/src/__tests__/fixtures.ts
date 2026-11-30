import { applicationCatalogSchema, builtinApplicationSchema, type BuiltinApplication } from "@ontomato/contracts/platform-identity";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { workbenchApplications } from "../../../workbench-server/src/services/applications/builtins";
import { catalogPartition, nativeLayouts } from "../native-layouts";
import { computed } from "vue";
import { BookOpen, Network, Table2 } from "lucide-vue-next";
import type { PlatformAccess, PlatformNavigation } from "@ontomato/platform-admin";
import type { AppPartition } from "../partition";

/**
 * A stand-in for the platform's navigation: a few pages of the Manager's groups, so the column's grouping and filtering
 * can be checked without mounting the ontology manager itself.
 */
export function generatedNavigation(): PlatformNavigation {
  return {
    groups: [
      { key: "ontology", titleKey: "nav.groupOntology" },
      { key: "knowledge", titleKey: "nav.groupKnowledge" },
    ],
    pages: [
      { path: "/ontology/playground", titleKey: "nav.ontologyGraph", icon: Network, group: "ontology", ownHeader: true },
      { path: "/ontology/objects", titleKey: "nav.objectTypes", icon: Network, group: "ontology", ownHeader: true },
      { path: "/browser/data", titleKey: "nav.dataBrowser", icon: Table2, group: "ontology", ownHeader: true },
      { path: "/ontology/knowledge", titleKey: "nav.businessKnowledge", icon: BookOpen, group: "knowledge", ownHeader: true },
    ],
  };
}

/** The platform's application table, cut down to the applications these pages belong to. */
export function partitionOf(): readonly AppPartition[] {
  return [
    {
      id: "browser",
      labelKey: "platform.objectBrowser",
      icon: "objects",
      category: "business",
      prefix: "/browser",
      sections: [
        { key: "browser:pages", titleKey: "platform.objectBrowser", paths: ["/ontology/playground", "/browser/data"] },
      ],
    },
    {
      id: "ontology",
      labelKey: "platform.ontologyManager",
      icon: "ontology",
      category: "build",
      prefix: "/ontology",
      sections: [
        { key: "ontology:model", titleKey: "nav.groupOntology", paths: ["/ontology/objects"] },
        { key: "ontology:knowledge", titleKey: "nav.groupKnowledge", paths: ["/ontology/knowledge"] },
      ],
    },
  ];
}

/** A fake catalogue response for the audience in each fixture. */
export function closedAccess(granted: readonly string[]): PlatformAccess {
  const entries = {
    "ontology-modeling": ["/ontology/playground", "/ontology/objects"],
    "data-browser": ["/browser/data"],
    "business-knowledge": ["/ontology/knowledge"],
    "feedback": ["/ops/feedback"],
  };
  const paths = granted.flatMap(value => entries[value as keyof typeof entries] ?? []);
  const canEnter = (path: string) => paths.includes(path);
  return { ready: true, error: null, canEnter, verifyEntry: async path => canEnter(path) ? "allowed" : "denied", load: async () => {} };
}

/** A navigation as the host computes it, so a factory argument matches the production shape. */
export function navigationOf(navigation: PlatformNavigation) {
  return computed(() => navigation);
}

export function readApplicationDeclarations(directory: string): BuiltinApplication[] {
  return readdirSync(directory).filter(file => file.endsWith(".json"))
    .map(file => builtinApplicationSchema.parse(JSON.parse(readFileSync(join(directory, file), "utf8"))));
}

export function catalogFixture(additional: BuiltinApplication[] = []) {
  const java = readApplicationDeclarations(join(__dirname, "../../../data-engine-core/src/main/resources/applications"));
  return applicationCatalogSchema.parse([...workbenchApplications, ...java, ...additional]
    .map(({ declaration, ...app }) => {
      const panelUses = [...(declaration.panelUses ?? [])];
      const { entryKey, home, path } = app.entry;
      if (entryKey && (!panelUses.length || home && !panelUses.some(use => use.id === entryKey || use.path === home))) {
        panelUses.push({ id: entryKey, names: declaration.names, pageKey: entryKey, path: home ?? path, kind: "native" });
      }
      return { ...app, ...declaration, releaseId: null, panelUses,
        ownerService: workbenchApplications.some(registered => registered.id === app.id) ? "workbench" : "data-engine",
        entryPaths: panelUses.map(use => use.path) };
    })
    .sort((a,b) => ["top","apps","bottom"].indexOf(a.rail) - ["top","apps","bottom"].indexOf(b.rail) || a.sort-b.sort || a.id.localeCompare(b.id)));
}
export function catalogPartitionFixture() { return catalogPartition(catalogFixture(), "en"); }

export function catalogEntryFixture(url: URL): Response {
  const path = url.searchParams.get("path");
  for (const app of catalogFixture()) {
    const uses = app.panelUses ?? [];
    const use = uses.find(entry => entry.path === path);
    const menuUses = uses.filter(entry => entry.inMenu !== false);
    if (use) return Response.json({
      applicationId: app.id, use, framePanelId: app.framePanelId,
      allowStandalone: app.allowStandalone ?? true,
      frame: null, content: null,
      menu: { singleEntry: menuUses.length <= 1, names: app.names, groups: app.groups ?? [], panelUses: menuUses },
    });
  }
  return Response.json({ error: { message: "Entry not found" } }, { status: 404 });
}


/** The built-in applications this repository ships, as Java declares them. */
export function builtinApplications(): BuiltinApplication[] {
  return readApplicationDeclarations(join(__dirname, "../../../data-engine-core/src/main/resources/applications"));
}

/**
 * Where the built-in applications' panel entries and their native menu tables disagree, for the native pages an edition
 * serves (big main's ruling, 2026-11-21): an entry with a menu name has a place in its table, and every address a table
 * lists is a native page or a declared entry — not both, not neither. `served` is the edition router's addresses; `own`
 * keeps to the listed addresses the edition is the one to judge (another edition's pages are its own run's).
 */
export function nativeEntryConflicts(
  served: ReadonlySet<string>, applications: readonly BuiltinApplication[], own: (path: string) => boolean = () => true,
): string[] {
  const conflicts: string[] = [];
  for (const application of applications) {
    const layout = nativeLayouts[application.entry.renderer];
    if (!layout) continue;
    const listed = [...layout.sections.flatMap((section) => "paths" in section ? section.paths : []), ...(layout.foot ? [layout.foot] : [])]
      .filter((path) => !path.includes(":"));
    const uses = application.declaration.panelUses ?? [];
    // A conversation application's shell column reads the same entry table directly; it has no legacy native menu table.
    if (uses.some(use => "kind" in use && use.kind === "frame-conversation")) continue;
    for (const use of uses) {
      if (use.inMenu !== false && !listed.includes(use.path)) conflicts.push(`${application.id}: ${use.path} is enabled for the menu but absent from its menu table`);
    }
    for (const path of listed.filter(own)) {
      const entry = uses.some((use) => use.path === path);
      if (served.has(path) === entry) conflicts.push(`${application.id}: ${path} is ${entry ? "both a native page and a panel entry" : "neither a native page nor a panel entry"}`);
    }
  }
  return conflicts;
}
