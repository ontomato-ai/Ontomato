import { z } from "zod";
import type { PlatformOntologyCountsResponse, PlatformOntologyType } from "@ontomato/contracts/platform-ontology";
import { platformTaskSchema } from "@ontomato/contracts/platform-schedules";
import { HttpError } from "../../utils/errors";
import type { AssistantCredentials } from "../../utils/assistant-credentials";
import type { JavaPanelReadResult, JavaPanelViewer, PreparedOwnerReadFacts } from "../product-panels/java-panel-reads";
import type { PanelReadSelection } from "../product-panels/registered-data-read";
import { ownerFactsRegistration, type RegisteredDataReadContext, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import {
  createPlatformOntologyCatalogueReads, ontologyCatalogueDataReadRegistrations, requireOntologyCatalogueType,
} from "./catalogue-reads";
import { PlatformOntologyOwnerReaders, type OntologyReadFact } from "./owners";
import {
  createPlatformOntologyReadAdapter, platformOntologyInstanceRecordInput, platformOntologyInstanceSearchInput, platformOntologyInstancesInput,
} from "./panel-reads";
import {
  findPlatformOntologyInstance, planPlatformOntologyBrowserDirectory, planPlatformOntologyInstanceDirectory,
  platformOntologyInstanceDirectories, platformOntologyStartNode, presentPlatformOntologyCounts,
  searchPlatformOntologyInstancePage, triggerObject,
} from "./query";
import { prepareRegisteredOntologyNeighbors } from "./registered-neighbors";
import { ONTOLOGY_TYPE, PLATFORM_ONTOLOGY_TYPES, TRIGGER } from "./schema";

export async function prepareRegisteredOntologyRead(
  selection: PanelReadSelection, viewer: JavaPanelViewer, credentials: AssistantCredentials, params: Record<string, unknown> = {},
): Promise<PreparedOwnerReadFacts | undefined> {
  if (selection.typeId !== ONTOLOGY_TYPE) return;
  switch (selection.method) {
    case "instances": return prepareInstances(viewer, credentials, params);
    case "instanceRecord": return prepareInstanceRecord(viewer, credentials, params);
  }
  if (selection.method === "neighbors") return prepareRegisteredOntologyNeighbors(viewer, credentials, params);
  if (selection.method === "instanceSearch") return prepareInstanceSearch(viewer, credentials, params);
  if (selection.method !== "start") return;
  return {
    facts: [{ call: { type: ONTOLOGY_TYPE, name: "start", parameters: {} } }],
    present(viewer, [name]) {
      if (name.status === "error") throw new HttpError(502, name.error, name.code ?? undefined);
      const memberName = name.status === "ready" ? z.string().parse(name.payload) : undefined;
      return { node: platformOntologyStartNode(viewer.userId, viewer.userName, memberName) };
    },
  };
}

function collectOntologyReadFacts() {
  const facts: OntologyReadFact[] = [];
  const indexes = new Map<string, number>();
  return {
    facts,
    register(fact: OntologyReadFact) {
      const key = JSON.stringify(fact);
      const previous = indexes.get(key);
      if (previous !== undefined) return previous;
      const index = facts.push(fact) - 1;
      indexes.set(key, index);
      return index;
    },
  };
}

function prepareInstanceSearch(
  viewer: JavaPanelViewer, credentials: AssistantCredentials, params: Record<string, unknown>,
): PreparedOwnerReadFacts {
  const input = platformOntologyInstanceSearchInput(params);
  const { all, types } = platformOntologyInstanceDirectories(input);
  const readers = new PlatformOntologyOwnerReaders(viewer, credentials);
  const { facts, register } = collectOntologyReadFacts();
  const directories = new Map(types.flatMap(({ id }) => {
    const plan = planPlatformOntologyInstanceDirectory(readers, id, !all);
    if (!plan) return [];
    return [[id, { plan, positions: plan.facts.map(register) }] as const];
  }));
  return {
    facts,
    async present(owner, results) {
      const page = await searchPlatformOntologyInstancePage(input, credentials.locale, async type => {
        const directory = directories.get(type);
        if (!directory) return { ok: false, status: "failed", reason: `Missing ontology instance directory fact: ${type}` };
        const { plan, positions } = directory;
        return plan.read(positions.map(index => results[index]));
      });
      return createPlatformOntologyReadAdapter(owner, credentials).presentInstanceSearchPage(page);
    },
  };
}

function prepareInstances(
  viewer: JavaPanelViewer, credentials: AssistantCredentials, params: Record<string, unknown>,
): PreparedOwnerReadFacts {
  const input = platformOntologyInstancesInput(params);
  const readers = new PlatformOntologyOwnerReaders(viewer, credentials);
  const directory = planPlatformOntologyBrowserDirectory(readers, input.type);
  return {
    facts: directory.facts,
    async present(owner, facts) {
      const page = await searchPlatformOntologyInstancePage(input, credentials.locale, () => directory.read(facts));
      return createPlatformOntologyReadAdapter(owner, credentials).presentInstancesPage(page);
    },
  };
}

function readTriggerInstance(result: JavaPanelReadResult) {
  switch (result.status) {
    case "ready": return triggerObject(platformTaskSchema.parse(result.payload));
    case "forbidden": throw new HttpError(403, result.error);
    case "error": {
      const status = result.code === "TASK_NOT_FOUND" ? 404 : result.code === "UNAUTHENTICATED" ? 401 : 502;
      throw new HttpError(status, result.error, result.code ?? undefined);
    }
    case "empty": throw new HttpError(502, "Missing trigger owner facts", "PANEL_READ_OWNER_RESPONSE_INVALID");
  }
}

function prepareInstanceRecord(
  viewer: JavaPanelViewer, credentials: AssistantCredentials, params: Record<string, unknown>,
): PreparedOwnerReadFacts {
  const object = platformOntologyInstanceRecordInput(params);
  if (object.className === TRIGGER) {
    return {
      facts: [{ call: { type: TRIGGER, name: "record", parameters: { primaryKey: object.primaryKey } } }],
      present: (owner, [result]) =>
        createPlatformOntologyReadAdapter(owner, credentials).presentInstanceRecord(object, readTriggerInstance(result)),
    };
  }
  const readers = new PlatformOntologyOwnerReaders(viewer, credentials);
  const directory = planPlatformOntologyBrowserDirectory(readers, object.className);
  return {
    facts: directory.facts,
    async present(owner, facts) {
      const item = findPlatformOntologyInstance(object, await directory.read(facts));
      return createPlatformOntologyReadAdapter(owner, credentials).presentInstanceRecord(object, item);
    },
  };
}

function prepareCounts(
  { owner, credentials }: RegisteredDataReadContext,
  types: readonly PlatformOntologyType[],
  present: (counts: PlatformOntologyCountsResponse, viewer: JavaPanelViewer) => unknown,
): PreparedOwnerReadFacts {
  const readers = new PlatformOntologyOwnerReaders(owner, credentials);
  const { facts, register } = collectOntologyReadFacts();
  const cells = new Map(types.map(({ id }) => {
    const plan = readers.planCount(id);
    const positions = plan.facts.map(register);
    return [id, { plan, positions }];
  }));
  return {
    facts,
    async present(viewer, results) {
      const response = await presentPlatformOntologyCounts(types, type => {
        const { plan, positions } = cells.get(type)!;
        return plan.read(positions.map(index => results[index]));
      });
      return present(response, viewer);
    },
  };
}

function catalogueCountRead(
  name: string,
  present: (catalogue: ReturnType<typeof createPlatformOntologyCatalogueReads>, counts: PlatformOntologyCountsResponse["counts"]) => unknown,
): RegisteredDataReadRegistration {
  return ownerFactsRegistration(ONTOLOGY_TYPE, name, context =>
    prepareCounts(context, PLATFORM_ONTOLOGY_TYPES, ({ counts }, viewer) =>
      present(createPlatformOntologyCatalogueReads(viewer, context.credentials), counts)));
}

function prepareRegisteredOntologyEntry(context: RegisteredDataReadContext) {
  return prepareRegisteredOntologyRead(context.selection, context.owner, context.credentials, context.params);
}

export const ontologyDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ...ontologyCatalogueDataReadRegistrations,
  ownerFactsRegistration(ONTOLOGY_TYPE, "counts", context =>
    prepareCounts(context, PLATFORM_ONTOLOGY_TYPES, response => response)),
  catalogueCountRead("countRows", (catalogue, counts) => catalogue.presentCountRows(counts)),
  catalogueCountRead("graphNodes", (catalogue, counts) => catalogue.presentGraphNodes(counts)),
  catalogueCountRead("instanceGraphClasses", (catalogue, counts) => catalogue.presentInstanceGraphClasses(counts)),
  ownerFactsRegistration(ONTOLOGY_TYPE, "record", context => {
    const type = requireOntologyCatalogueType(context.selection.primaryKey!);
    return prepareCounts(context, [type], ({ counts: [count] }, viewer) =>
      createPlatformOntologyCatalogueReads(viewer, context.credentials).presentTypeRecord(type, count));
  }),
  ...(["instances", "instanceRecord", "neighbors", "instanceSearch", "start"] as const).map(method =>
    ownerFactsRegistration(ONTOLOGY_TYPE, method, prepareRegisteredOntologyEntry)),
];
