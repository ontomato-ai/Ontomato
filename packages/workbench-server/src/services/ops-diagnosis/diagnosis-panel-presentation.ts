import path from "node:path";
import type { ArtifactFileTreeNode, WorkspaceManifest } from "@ontomato/contracts/observe";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";

function flattenArtifactFiles(
  nodes: readonly ArtifactFileTreeNode[],
  out: ArtifactFileTreeNode[] = [],
): ArtifactFileTreeNode[] {
  for (const node of nodes) {
    if (node.type === "file") {
      out.push(node);
    } else if (node.children?.length) {
      flattenArtifactFiles(node.children, out);
    }
  }
  return out;
}

export function formatJsonPreview(content: string, filePath: string): string {
  const lower = filePath.toLowerCase();
  if (!lower.endsWith(".json") && !lower.endsWith(".jsonl")) return content;
  try {
    if (lower.endsWith(".jsonl")) {
      return content
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.stringify(JSON.parse(line), null, 2))
        .join("\n---\n");
    }
    return JSON.stringify(JSON.parse(content), null, 2);
  } catch {
    return content;
  }
}

export function localizedStatusLabel(status: string, locale?: string): string {
  switch (status) {
    case "running": return tForLocale(locale, "panels.ops.status.running");
    case "stopping": return tForLocale(locale, "panels.ops.status.stopping");
    case "completed": return tForLocale(locale, "panels.ops.status.completed");
    case "stopped": return tForLocale(locale, "panels.ops.status.stopped");
    case "failed": return tForLocale(locale, "panels.ops.status.failed");
    case "success": return tForLocale(locale, "panels.ops.status.success");
    case "error": return tForLocale(locale, "panels.ops.status.error");
    case "cancelled": return tForLocale(locale, "panels.ops.status.cancelled");
    case "collecting": return tForLocale(locale, "panels.ops.status.collecting");
    case "ready": return tForLocale(locale, "panels.ops.status.ready");
    default: return status;
  }
}

export function statusTone(status: string): "info" | "success" | "warning" | "danger" | "default" {
  switch (status) {
    case "running":
    case "collecting":
      return "info";
    case "completed":
    case "success":
    case "ready":
      return "success";
    case "stopping":
    case "stopped":
    case "cancelled":
      return "warning";
    case "failed":
    case "error":
      return "danger";
    default:
      return "default";
  }
}

export function artifactEvidenceRuns(className: string, manifest: WorkspaceManifest, locale?: string): PanelRecord[] {
  const runs = manifest.evidence?.runs ?? [];
  return runs.map((run) => ({
    className,
    primaryKey: run.runId,
    label: run.owner,
    fields: {
      owner: run.owner,
      sessionId: run.sessionId,
      runId: run.runId,
      artifactIds: run.artifactIds.join("\n"),
    },
    fieldLabels: {
      owner: tForLocale(locale, "panels.ops.fields.owner"),
      sessionId: tForLocale(locale, "panels.ops.fields.sessionId"),
      runId: tForLocale(locale, "panels.ops.fields.runId"),
      artifactIds: tForLocale(locale, "panels.ops.fields.artifacts"),
    },
  }));
}

export function artifactEvidenceGaps(className: string, manifest: WorkspaceManifest, locale?: string): PanelRecord[] {
  const gaps = manifest.evidence?.gaps ?? [];
  return gaps.map((gap, index) => ({
    className,
    primaryKey: `${gap.source}:${gap.code}:${index}`,
    label: gap.message,
    fields: {
      source: gap.source,
      code: gap.code,
      message: gap.message,
    },
    fieldLabels: {
      source: tForLocale(locale, "panels.ops.fields.source"),
      code: tForLocale(locale, "panels.ops.fields.code"),
      message: tForLocale(locale, "panels.ops.fields.message"),
    },
    tones: { message: "warning" },
  }));
}

export function artifactFileRecords(className: string, nodes: readonly ArtifactFileTreeNode[], locale?: string): PanelRecord[] {
  return flattenArtifactFiles(nodes).map((node) => ({
    className,
    primaryKey: node.path,
    label: node.name,
    fields: {
      path: node.path,
      name: node.name,
      size: node.size ?? 0,
    },
    fieldLabels: {
      path: tForLocale(locale, "panels.ops.fields.path"),
      name: tForLocale(locale, "panels.ops.fields.name"),
      size: tForLocale(locale, "panels.ops.fields.size"),
    },
  }));
}

export function assertValidRelativeFilePath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (!normalized || normalized.includes("..") || path.isAbsolute(normalized) || normalized.includes("\0")) {
    throw new HttpError(400, "Invalid file path");
  }
  return normalized;
}

