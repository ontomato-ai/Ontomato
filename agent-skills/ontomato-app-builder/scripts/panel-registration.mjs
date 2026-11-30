import { isDeepStrictEqual } from "node:util";
import { currentSdkClient } from "./current-sdk.mjs";

const productPath = (kind, id) => `/api/product-${kind}s/${encodeURIComponent(id)}`;
const PROJECTION_DETAIL_READ_SOURCE = {
  kind: "registered",
  applicationId: "ontology",
  useId: "use-ontology-projection-detail",
};
const PRODUCT_PROJECTION_TYPE = "platform:ProductProjection";

function projectionDetailRead(member, dataName, id) {
  return {
    source: PROJECTION_DETAIL_READ_SOURCE,
    memberPath: [{ member }],
    dataName,
    inputs: { target: { className: PRODUCT_PROJECTION_TYPE, primaryKey: id } },
  };
}

function readValue(result, label) {
  if (result?.status === "ready") return result.value;
  if (result?.status === "empty") throw new Error(`Projection usage read '${label}' is empty`);
  if (result?.status === "forbidden") throw new Error(`Projection usage read '${label}' is forbidden${result.reason ? `: ${result.reason}` : ""}`);
  if (result?.status === "error") throw new Error(`Projection usage read '${label}' failed${result.message ? `: ${result.message}` : ""}`);
  throw new Error(`Projection usage read '${label}' returned no result`);
}

async function readAnswer(response, method, path) {
  const text = await response.text();
  const answer = text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined;
  if (!response.ok || answer?.success === false || answer?.error) {
    const code = answer?.error?.code ?? answer?.code;
    const reason = answer?.error?.message ?? answer?.message ?? (typeof answer?.error === "string" ? answer.error : text);
    throw new Error(`${method} ${path} failed: ${response.status}${code === undefined ? "" : ` ${code}`} ${reason}`);
  }
  return answer;
}

export function requireApplicationId(id) {
  if (!id.startsWith("app-")) throw new Error("Application ID must start with app-");
}

export function requireDomainProductId(label, id, checks) {
  // Older installed SDK releases predate platform-owned records.
  const result = checks.domainProductIdSchema?.safeParse(id);
  if (result?.success === false) throw new Error(`${label}: ${result.error.issues[0].message}`);
}

function requireMode(mode) {
  if (mode !== "create" && mode !== "update") throw new Error("Expected mode create or update");
}

function productBody({ mode, revision, input }) {
  requireMode(mode);
  if (mode === "create" ? revision !== undefined : !Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error(mode === "create" ? "Create takes no revision" : "Update requires a positive current owner revision");
  }
  return { ...input, revision: mode === "create" ? 0 : revision };
}

function registrationIssues(issues) {
  return issues.flatMap(issue => {
    if (issue.code === "invalid_union") {
      const mismatchedComponent = ({ issues }) => issues.some(item =>
        item.path.at(-1) === "componentId" && ["invalid_literal", "invalid_enum_value"].includes(item.code));
      const [branch] = [...issue.unionErrors].sort((left, right) =>
        Number(mismatchedComponent(left)) - Number(mismatchedComponent(right)) || left.issues.length - right.issues.length);
      return registrationIssues(branch.issues);
    }
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map(key => `${[...issue.path, key].join(".")}: unexpected field`);
    }
    const field = issue.path.join(".") || "input";
    const message = issue.code === "invalid_type" && issue.received === "undefined" ? "required field is missing" : issue.message;
    return [`${field}: ${message}`];
  });
}

export function domainApplicationIconChoices(checks) {
  const choices = checks.domainApplicationIconKeys;
  if (!choices) throw new Error("The current SDK does not declare domain application icons");
  return choices;
}

function applicationReferencesBody(input) {
  return {
    domainId: "domain",
    ...(input.declaration?.icon !== undefined && { icon: input.declaration.icon }),
    ...(input.framePanelId !== undefined && { framePanelId: input.framePanelId }),
    uses: (input.panelUses ?? []).map(({ id, panelId, inputs, defaultAgent, pageComposer, icon }) => ({
      id,
      panelId,
      ...(inputs !== undefined && { inputs }),
      ...(defaultAgent !== undefined && { defaultAgent }),
      ...(pageComposer !== undefined && { pageComposer }),
      ...(icon !== undefined && { icon }),
    })),
    ...(input.theme !== undefined && { theme: input.theme }),
    delivery: input.delivery
      ? { panels: input.delivery.panels, projections: input.delivery.projections }
      : { panels: [], projections: [] },
  };
}

/** Validate application icon and reference constraints against the shared registration contract. */
export function checkApplicationReferences(input, checks) {
  const result = checks.applicationPanelReferencesRequestSchema?.safeParse(applicationReferencesBody(input));
  if (result?.success !== false) return;
  const [issue] = result.error.issues;
  const [head, index, field] = issue.path ?? [];
  if (head === "icon") {
    const choices = domainApplicationIconChoices(checks);
    throw new Error(`declaration.icon '${input.declaration?.icon}' is not available for a domain application. Choose one of ${choices.join(", ")}`);
  }
  if (head === "uses" && typeof index === "number" && field === "icon") {
    const choices = domainApplicationIconChoices(checks);
    throw new Error(`panelUses[${index}].icon '${input.panelUses[index]?.icon}' is not available for a domain application. Choose one of ${choices.join(", ")}`);
  }
  const path = head === "uses" ? ["panelUses", ...issue.path.slice(1)] : (issue.path ?? []);
  throw new Error(registrationIssues([{ ...issue, path }])[0]);
}

export function panelRegistrationRecords({ projections = [], panels = [], applications = [] }, checks) {
  for (const { id, mode, input } of applications) {
    try {
      requireMode(mode);
      if (mode === "create") {
        requireApplicationId(id);
        if (input.declaration == null || input.initialOpenEntryIds == null) {
          throw new Error("Application creation requires declaration and initialOpenEntryIds");
        }
        const parsed = checks.applicationCatalogueCreateSchema?.safeParse(input);
        if (parsed?.success === false) throw new Error(registrationIssues(parsed.error.issues).join("\n"));
      } else {
        const allowed = ["entry", "panelUses", "framePanelId", "theme", "delivery", "declaration"];
        const unexpected = Object.keys(input).filter(key => !allowed.includes(key));
        if (unexpected.length) {
          throw new Error(`Application update does not accept ${unexpected.join(", ")}. Use entry, panelUses, optional framePanelId and optional declaration`);
        }
        const { declaration, ...entries } = input;
        const parsed = checks.applicationEntriesUpdateSchema?.safeParse(entries);
        if (parsed?.success === false) throw new Error(registrationIssues(parsed.error.issues).join("\n"));
        if (declaration !== undefined) {
          checks.applicationIdentityUpdateSchema.partial().strict().parse(declaration);
        }
      }
      const root = `/applications/${id}`;
      if (!Array.isArray(input.panelUses)) throw new Error("panelUses must be an array");
      for (const [field, path] of [
        ["entry.path", input.entry?.path],
        ...input.panelUses.map(({ path }, index) => [`panelUses[${index}].path`, path]),
      ]) {
        if (field === "entry.path" && path === root) continue;
        if (typeof path !== "string" || !path.startsWith(root + "/") ||
            !new URL(path, "https://panel.invalid").pathname.startsWith(root + "/")) {
          throw new Error(`${field} must be under ${root}/`);
        }
      }
      for (let index = 0; index < input.panelUses.length; index++) {
        const pageComposer = input.panelUses[index]?.pageComposer;
        if (pageComposer !== undefined && pageComposer !== "bottom" && pageComposer !== "none") {
          throw new Error(`panelUses[${index}].pageComposer '${pageComposer}' must be 'bottom' or 'none'`);
        }
      }
      checkApplicationReferences(input, checks);
    } catch (error) {
      throw new Error(`application ${id}: ${error.message}`, { cause: error });
    }
  }
  return [
    ["projection", projections, "registerProductProjectionRequestSchema"],
    ["panel", panels, "registerProductPanelRequestSchema"],
  ].map(([kind, records, schema]) => [
    kind,
    records.map(item => {
      requireDomainProductId(`${kind} ${item.id}`, item.id, checks);
      const result = checks[schema].safeParse(productBody(item));
      if (!result.success) {
        throw new Error(`${kind} ${item.id}: ${registrationIssues(result.error.issues).join("\n")}`);
      }
      return { id: item.id, body: result.data };
    }),
  ]);
}

export function panelRegistrationClient({ workbenchUrl, ontologyUrl = `${workbenchUrl}/api/data-query`, headers = {} }) {
  const sdk = currentSdkClient({ workbenchUrl, headers });
  const send = (base, method, path, body, requestHeaders) => fetch(base + path, {
    method,
    headers: { ...headers, Accept: "application/json", "Content-Type": "application/json", ...requestHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
  });
  const call = async (base, method, path, body, requestHeaders) =>
    readAnswer(await send(base, method, path, body, requestHeaders), method, path);
  async function currentRecord(kind, id) {
    const path = productPath(kind, id);
    const response = await send(workbenchUrl, "GET", path);
    return response.status === 404 ? null : (await readAnswer(response, "GET", path))[kind];
  }

  async function currentRevision(kind, id) {
    const answer = await call(workbenchUrl, "GET", productPath(kind, id));
    const revision = answer[kind].revision;
    if (!Number.isSafeInteger(revision) || revision <= 0) throw new Error(`Owner response for ${kind} ${id} has no current revision`);
    return revision;
  }

  return {
    currentRecord,
    async projectionUsedBy(id, checks) {
      const answer = await call(workbenchUrl, "POST", "/api/product-panels/read-batch", {
        reads: [
          projectionDetailRead("summary", "record", id),
          projectionDetailRead("usedByList", "rows", id),
        ],
      });
      const [recordResult, rowsResult] = answer.results;
      const record = readValue(recordResult, "record");
      const rows = rowsResult?.status === "empty" ? [] : readValue(rowsResult, "rows");
      return checks.productProjectionUsedBySchema.parse({
        panels: rows.map(row => ({ id: row.primaryKey, name: row.label })),
        hiddenCount: record.outputs.hiddenUsedByCount,
      });
    },
    currentRevision,
    async deleteApplication(id) {
      await call(ontologyUrl, "DELETE", `/platform/applications/${encodeURIComponent(id)}`);
      return { success: true };
    },
    async deletePanel(id) {
      return call(workbenchUrl, "DELETE", productPath("panel", id));
    },
    async findChartSource(sourceCard, checks) {
      const endpoint = `/api${checks.CHART_PROJECTION_SOURCES_PATH}?${new URLSearchParams(sourceCard)}`;
      const { projectionId } = checks.chartProjectionLookupResponseSchema.parse(await call(workbenchUrl, "GET", endpoint));
      if (projectionId === null) return null;
      const result = await call(workbenchUrl, "GET", productPath("projection", projectionId));
      return checks.productProjectionResponseSchema.parse(result).projection;
    },
    async registerChartSource(sourceCard, checks) {
      const result = await call(workbenchUrl, "POST", `/api${checks.CHART_PROJECTION_SOURCES_PATH}`, sourceCard);
      return checks.registerChartProjectionResponseSchema.parse(result).projection;
    },
    async register(material, onRegistered, checks, recoveredProjectionPanels = new Map()) {
      const { projections = [], panels = [], applications = [], ...unknown } = material;
      if (Object.keys(unknown).length) throw new Error(`Unknown registration fields: ${Object.keys(unknown).join(", ")}`);
      async function apply(kind, items, write) {
        for (const item of items) {
          try {
            await write(item);
            await onRegistered(kind, item.id);
          } catch (error) {
            throw new Error(`${kind} ${item.id}: ${error.message}`, { cause: error });
          }
        }
      }

      if (projections.length || panels.length || applications.some(({ input }) => input.declaration !== undefined)) {
        checks ??= await sdk.check(await sdk.current());
      }
      const writes = panelRegistrationRecords({ projections, panels, applications }, checks);
      for (const [kind, items] of writes) {
        await apply(kind, items, async ({ id, body }) => {
          const panelId = kind === "projection" ? recoveredProjectionPanels.get(id) : undefined;
          const guard = panelId === undefined ? undefined : { [checks.PROJECTION_REUSE_PANEL_HEADER]: panelId };
          const answer = await call(workbenchUrl, "PUT", productPath(kind, id), body, guard);
          if (answer[kind].revision !== body.revision + 1) {
            throw new Error(`Owner did not advance revision ${body.revision} by one`);
          }
        });
      }
      await apply("application", applications, async ({ id, mode, input }) => {
        const application = `/platform/applications/${encodeURIComponent(id)}`;
        const path = `${application}/panel-uses`;
        if (mode === "create") {
          // Reject an occupied ID before sending its creation body.
          const existing = await send(ontologyUrl, "GET", path);
          if (existing.status !== 404) {
            await readAnswer(existing, "GET", path);
            throw new Error("Application already exists");
          }
          await call(ontologyUrl, "PUT", path, input);
          return;
        }

        const { declaration, ...entries } = input;
        let identity;
        if (declaration !== undefined) {
          const answer = await call(ontologyUrl, "GET", `/platform/applications/catalogue/${encodeURIComponent(id)}`);
          const { names, descriptions, icon } = checks.applicationCatalogueRecordSchema.parse(answer.data);
          const current = { names, descriptions, icon };
          const requested = checks.applicationIdentityUpdateSchema.parse({ ...current, ...declaration });
          if (!isDeepStrictEqual(current, requested)) identity = requested;
        }
        await call(ontologyUrl, "PUT", path, entries);
        if (identity) await call(ontologyUrl, "PUT", `${application}/identity`, identity);
      });
    },
  };
}
