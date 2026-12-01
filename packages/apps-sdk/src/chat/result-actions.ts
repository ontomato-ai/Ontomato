import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { MessageActionContext } from "@ontomato/agent-shell-ui";

import { artifactPath } from "@ontomato/contracts/agent-artifact-markdown";
import { markdownLinks } from "@ontomato/foundation-ui/markdown";

export function replyResultPaths(text: string): string[] {
  return [...new Set(markdownLinks(text).map(link => artifactPath(link.href))
    .filter((path): path is string => Boolean(path && path.startsWith("outputs/") && /\.(?:md|dataset\.json|chart\.json)$/i.test(path))))];
}

/** Only offer delivery actions for files actually referenced by this answer. */
export function replyResultFiles(scope: MessageActionContext, artifacts: readonly RuntimeArtifact[]) {
  const paths = replyResultPaths(scope.text);
  const files = artifacts.filter(file => file.sessionId === scope.sessionId && file.runId === scope.runId
    && file.path.startsWith("outputs/") && paths.includes(file.path));
  const report = files.filter(file => /\.md$/i.test(file.path)).sort((a, b) => b.seq - a.seq)[0] ?? null;
  return { report, hasData: files.some(file => /\.(?:dataset|chart)\.json$/i.test(file.path)) };
}
