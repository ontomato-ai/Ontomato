import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { MessageActionContext } from "@ontomato/agent-shell-ui";

import { artifactPath } from "@ontomato/contracts/agent-artifact-markdown";
import { markdownLinks } from "@ontomato/foundation-ui/markdown";

export function replyResultPaths(text: string): string[] {
  return [...new Set(markdownLinks(text, { includeImages: true }).map(link => artifactPath(link.href))
    .filter((path): path is string => Boolean(path && path.startsWith("outputs/") && /\.(?:md|dataset\.json|chart\.json)$/i.test(path))))];
}

/** Resolved files are admitted for this answer by the host, including delegated outputs and earlier references. */
export function replyResultFiles(scope: MessageActionContext, artifacts: readonly RuntimeArtifact[], resolved: readonly RuntimeArtifact[] = []) {
  const paths = replyResultPaths(scope.text);
  const files = [...artifacts.filter(file => file.runId === scope.runId), ...resolved]
    .filter(file => file.sessionId === scope.sessionId && file.path.startsWith("outputs/") && paths.includes(file.path))
    .filter((file, index, rows) => rows.findIndex(row => row.id === file.id) === index);
  const report = files.filter(file => /\.md$/i.test(file.path)).sort((a, b) => b.seq - a.seq)[0] ?? null;
  const data = files.filter(file => /\.(?:dataset|chart)\.json$/i.test(file.path));
  return { report, data };
}
