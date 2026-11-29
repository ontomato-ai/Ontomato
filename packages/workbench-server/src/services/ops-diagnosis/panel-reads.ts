import {
  defaultRegisteredJavaCall, ownerReadRegistration,
  type RegisteredDataReadRegistration,
} from "../product-panels/registered-data-read";
import { z } from "zod";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import { assertManagement } from "../../identity/management";
import path from "node:path";
import type { KnowledgeTreeNode } from "@ontomato/contracts/diagnosis";
import type { WorkspaceManifest } from "@ontomato/contracts/observe";
import {
  DSL_QUERY,
  OPS_KNOWLEDGE,
  TURN_EVIDENCE,
} from "@ontomato/contracts/platform-object-types";
import type { PanelFormDescription, PanelFormValues, PanelRecord } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import { parseTurnKey } from "../../logging/log-context";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import {
  KnowledgeNotFoundError,
  KnowledgePathError,
  listKnowledgeTree,
  readKnowledgeMarkdown,
} from "../../platform/diagnosis/observe/agent/knowledge-store";
import { getArtifactRetentionSnapshot } from "../../platform/diagnosis/observe/artifact-retention/store";
import { hasArtifactRetention } from "../../platform/diagnosis/observe/artifact-retention/types";
import {
  getFileTree,
  readWorkspaceFilePreview,
} from "../../platform/diagnosis/observe/workspaces/artifact-file";
import { getCollectingTurnWorkspace, listCollectingTurnWorkspaces } from "../../platform/diagnosis/observe/workspaces/builder";
import { listWorkspaces, loadManifest } from "../../platform/diagnosis/observe/workspaces/store";
import { HttpError } from "../../utils/errors";
import type { ProductOwner } from "../product-governance/service-authentication";
import {
  artifactEvidenceGaps,
  artifactEvidenceRuns,
  artifactFileRecords,
  assertValidRelativeFilePath,
  formatJsonPreview,
  localizedStatusLabel,
  statusTone,
} from "./diagnosis-panel-presentation";

export async function requireDslQueryAccess(
  operation: typeof workbenchManagement.opsDslRead | typeof workbenchManagement.opsDslExecute,
  owner: Pick<ProductOwner, "domainId">,
  viewer: AssistantCredentials,
): Promise<void> {
  try {
    await assertManagement(operation, owner, viewer);
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== "DEPENDENCY_UNAVAILABLE") throw error;
    const unavailable = new HttpError(503, error.message, error.code);
    unavailable.cause = error;
    throw unavailable;
  }
}

function flattenKnowledgeFiles(node: KnowledgeTreeNode, out: KnowledgeTreeNode[] = []): KnowledgeTreeNode[] {
  if (node.type === "file") {
    out.push(node);
    return out;
  }
  for (const child of node.children ?? []) {
    flattenKnowledgeFiles(child, out);
  }
  return out;
}

export function opsKnowledgeFileReads(locale?: string) {
  return {
    files(): PanelRecord[] {
      const root = listKnowledgeTree();
      return flattenKnowledgeFiles(root).map((node) => ({
        className: OPS_KNOWLEDGE,
        primaryKey: node.path,
        label: node.name,
        fields: {
          path: node.path,
          name: node.name,
        },
        fieldLabels: {
          path: tForLocale(locale, "panels.ops.fields.path"),
          name: tForLocale(locale, "panels.ops.fields.name"),
        },
      }));
    },
    record(filePath: string): PanelRecord {
      try {
        const file = readKnowledgeMarkdown(filePath);
        return {
          className: OPS_KNOWLEDGE,
          primaryKey: file.path,
          label: file.title,
          subtitle: file.path,
          fields: {
            path: file.path,
            title: file.title,
            content: file.content,
            updatedAt: file.updatedAt,
          },
          fieldLabels: {
            path: tForLocale(locale, "panels.ops.fields.path"),
            title: tForLocale(locale, "panels.ops.fields.title"),
            updatedAt: tForLocale(locale, "panels.ops.fields.updatedAt"),
          },
        };
      } catch (error) {
        if (error instanceof KnowledgePathError) throw new HttpError(400, error.message);
        if (error instanceof KnowledgeNotFoundError) throw new HttpError(404, error.message);
        throw error;
      }
    },
  };
}

const opsKnowledgeReadApproval = z.literal(workbenchManagement.opsKnowledgeRead.id);

export function turnEvidenceReads(owner: ProductOwner, locale: string | undefined) {
  async function requireTurnManifest(turnKey: string, includeCollecting = false): Promise<WorkspaceManifest> {
    const domainId = owner.domainId;
    if (!parseTurnKey(turnKey)) throw new HttpError(400, "Invalid turnKey");
    const collecting = includeCollecting ? getCollectingTurnWorkspace(turnKey) : undefined;
    const manifest = collecting ?? loadManifest(turnKey);
    if (!manifest || manifest.domainId !== domainId) {
      throw new HttpError(404, "Turn workspace not found");
    }
    return manifest;
  }

  return {
    async list(params: { search?: string } = {}): Promise<PanelRecord[]> {
      const domainId = owner.domainId;
      const keptKeys = await getArtifactRetentionSnapshot();
      const keyword = (params.search ?? "").trim().toLowerCase();
      const workspaces = [...listWorkspaces(), ...listCollectingTurnWorkspaces()]
        .filter((item) => item.domainId === domainId)
        .map((item) => [item.turnKey || item.workspaceId, item] as const);
      const rows = [...new Map(workspaces)]
        .map(([key, item]) => {
          const kept = hasArtifactRetention(keptKeys, "turn-workspace", key);
          return { item, key, kept };
        })
        .filter(({ item, key }) => {
          if (!keyword) return true;
          return key.toLowerCase().includes(keyword) || (item.question ?? "").toLowerCase().includes(keyword);
        })
        .sort((a, b) => {
          const collectingDiff = Number(b.item.status === "collecting") - Number(a.item.status === "collecting");
          if (collectingDiff !== 0) return collectingDiff;
          const keptDiff = Number(b.kept) - Number(a.kept);
          if (keptDiff !== 0) return keptDiff;
          return (b.item.createdAt || "").localeCompare(a.item.createdAt || "");
        });

      return rows.map(({ item, key, kept }) => {
        const question = item.question?.replace(/\s+/g, " ").trim() || key;
        const status = item.status || "ready";
        const tone = statusTone(status);
        return {
          className: TURN_EVIDENCE,
          primaryKey: key,
          label: question,
          subtitle: key,
          fields: {
            turnKey: key,
            question,
            status,
            statusLabel: localizedStatusLabel(status, locale),
            statusTone: tone,
            kept,
            keptLabel: kept ? tForLocale(locale, "panels.ops.kept") : "",
            createdAt: item.createdAt ?? "",
            hasEvidence: Boolean(item.evidence),
          },
          fieldLabels: {
            turnKey: tForLocale(locale, "panels.ops.fields.turnKey"),
            question: tForLocale(locale, "panels.ops.fields.question"),
            statusLabel: tForLocale(locale, "panels.ops.fields.status"),
            keptLabel: tForLocale(locale, "panels.ops.fields.retention"),
            createdAt: tForLocale(locale, "panels.ops.fields.createdAt"),
          },
          tones: {
            statusLabel: tone,
            hasEvidence: item.evidence ? "info" : "warning",
            ...(kept ? { keptLabel: "info" as const } : {}),
          },
        };
      });
    },

    async record(turnKey: string): Promise<PanelRecord> {
      const manifest = await requireTurnManifest(turnKey, true);
      const keptKeys = await getArtifactRetentionSnapshot();
      const key = manifest.turnKey || manifest.workspaceId;
      const kept = hasArtifactRetention(keptKeys, "turn-workspace", key);
      const hasEvidence = Boolean(manifest.evidence);
      const status = manifest.status || "ready";
      const tone = statusTone(status);
      const question = manifest.question?.replace(/\s+/g, " ").trim() || key;
      return {
        className: TURN_EVIDENCE,
        primaryKey: key,
        label: question,
        subtitle: key,
        fields: {
          turnKey: key,
          question,
          status,
          statusLabel: localizedStatusLabel(status, locale),
          statusTone: tone,
          kept,
          keptLabel: kept ? tForLocale(locale, "panels.ops.kept") : "",
          createdAt: manifest.createdAt ?? "",
          hasEvidence,
          evidenceHint: status === "collecting" ? "" : tForLocale(
            locale,
            hasEvidence ? "panels.ops.evidence.referenceHint" : "panels.ops.evidence.legacyHint",
          ),
          evidenceJson: manifest.evidence ? JSON.stringify(manifest.evidence, null, 2) : "",
          runCount: manifest.evidence?.runs.length ?? 0,
          gapCount: manifest.evidence?.gaps.length ?? 0,
        },
        fieldLabels: {
          turnKey: tForLocale(locale, "panels.ops.fields.turnKey"),
          statusLabel: tForLocale(locale, "panels.ops.fields.status"),
          keptLabel: tForLocale(locale, "panels.ops.fields.retention"),
          createdAt: tForLocale(locale, "panels.ops.fields.createdAt"),
          evidenceHint: tForLocale(locale, "panels.ops.fields.evidenceNote"),
        },
        tones: {
          statusLabel: tone,
          hasEvidence: hasEvidence ? "info" : "warning",
          ...(kept ? { keptLabel: "info" as const } : {}),
        },
        outputs: { status, kept, hasEvidence },
      };
    },

    async evidenceRuns(turnKey: string): Promise<PanelRecord[]> {
      const manifest = await requireTurnManifest(turnKey, true);
      return artifactEvidenceRuns(TURN_EVIDENCE, manifest, locale);
    },

    async evidenceGaps(turnKey: string): Promise<PanelRecord[]> {
      const manifest = await requireTurnManifest(turnKey, true);
      return artifactEvidenceGaps(TURN_EVIDENCE, manifest, locale);
    },

    async files(turnKey: string): Promise<PanelRecord[]> {
      const manifest = await requireTurnManifest(turnKey, true);
      if (manifest.status === "collecting") return [];
      const tree = getFileTree(turnKey);
      const nodes = tree ? (tree.children ?? [tree]) : [];
      return artifactFileRecords(TURN_EVIDENCE, nodes, locale);
    },

    async file(turnKey: string, filePath: string): Promise<PanelRecord> {
      await requireTurnManifest(turnKey);
      const safePath = assertValidRelativeFilePath(filePath);
      const preview = await readWorkspaceFilePreview(turnKey, safePath);
      if (!preview) throw new HttpError(404, "Artifact file not found");
      const name = path.posix.basename(safePath);
      return {
        className: TURN_EVIDENCE,
        primaryKey: safePath,
        label: name,
        subtitle: safePath,
        fields: {
          path: safePath,
          name,
          content: formatJsonPreview(preview.content, safePath),
          truncated: preview.truncated,
          size: preview.size,
          loadedBytes: preview.loadedBytes,
        },
        fieldLabels: {
          path: tForLocale(locale, "panels.ops.fields.path"),
          size: tForLocale(locale, "panels.ops.fields.size"),
        },
      };
    },
  };
}

export const DEFAULT_DSL_QUERY_TEXT = `{
  "answer": {
    "steps": [
      {
        "graph": {
          "patterns": [
            {
              "objects": [
                {
                  "variable": "object",
                  "class": "/class"
                }
              ]
            }
          ]
        },
        "output": {
          "fields": [
            {
              "variable": "object",
              "field": "field",
              "as": "field"
            }
          ]
        }
      }
    ]
  }
}`;

export function dslQueryReads(locale: string | undefined) {
  return {
    async form(params?: { values?: PanelFormValues; changedField?: string | null }): Promise<PanelFormDescription> {
      const dslText = typeof params?.values?.dsl === "string" ? params.values.dsl : DEFAULT_DSL_QUERY_TEXT;
      return {
        values: { dsl: dslText },
        fields: [
          {
            path: "/dsl",
            label: tForLocale(locale, "panels.ops.dsl.fieldLabel"),
            help: tForLocale(locale, "panels.ops.dsl.fieldHelp"),
            control: { kind: "code", language: "json" },
            valueSchema: { type: "string" },
            defaultValue: DEFAULT_DSL_QUERY_TEXT,
            required: true,
            readOnly: false,
          },
        ],
        errors: [],
        save: {
          method: "POST",
          path: "/panel-operations/read",
          bodySchema: {
            type: "object",
            properties: {
              dsl: { type: "string" },
            },
            required: ["dsl"],
          },
        },
      };
    },
  };
}

export const opsDiagnosisDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ...(["files", "record"] as const).map(method =>
    ownerReadRegistration(OPS_KNOWLEDGE, method, context => ({
      call: defaultRegisteredJavaCall(context),
      present(payload: unknown) {
        opsKnowledgeReadApproval.parse(payload);
        const reads = opsKnowledgeFileReads(context.credentials.locale);
        return method === "files" ? reads.files() : reads.record(context.params.path as string);
      },
    }))),
  ownerReadRegistration(DSL_QUERY, "form", context => ({
    call: {
      type: DSL_QUERY,
      name: context.selection.method,
      parameters: { ...(context.selection.primaryKey !== undefined && { primaryKey: context.selection.primaryKey }) },
    },
    present(payload: unknown) {
      z.literal(workbenchManagement.opsDslRead.id).parse(payload);
      return dslQueryReads(context.credentials.locale).form({
        values: context.params.values as PanelFormValues | undefined,
        changedField: context.params.changedField as string | null | undefined,
      });
    },
  })),
  ...(["list", "record", "evidenceRuns", "evidenceGaps", "files", "file"] as const).map(method =>
    ownerReadRegistration(TURN_EVIDENCE, method, context => ({
      call: defaultRegisteredJavaCall(context),
      present(payload: unknown) {
        z.literal(workbenchManagement.opsTurnEvidenceRead.id).parse(payload);
        const reads = turnEvidenceReads(context.owner, context.credentials.locale);
        const key = context.selection.primaryKey!;
        switch (method) {
          case "list": return reads.list({ search: context.params.search as string | undefined });
          case "record": return reads.record(key);
          case "evidenceRuns": return reads.evidenceRuns(key);
          case "evidenceGaps": return reads.evidenceGaps(key);
          case "files": return reads.files(key);
          case "file": return reads.file(key, context.params.path as string);
        }
      },
    }))),
];
