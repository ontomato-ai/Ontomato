import type { LegacyResponse } from "agent-session-legacy-reference";
import type { AgentSessionTaskProcessSnapshot } from "@ontomato/contracts/agent-session-read-values";
import { registeredTaskResponse, type ResponseItem } from "../../../../../../../packages/agent-shell-ui/src/view";

// The inline TaskProcess renders this response's steps and final Markdown. Unlike the surrounding conversation, it
// does not display the initial request, detached notifications, usage, time footer, artifact previews or nested cards.
// Keep text and expansion strings intact. Layout and the expansion toggle's own state are outside the value comparison.
export function visibleTaskCard(response: Pick<ResponseItem | LegacyResponse, "process" | "answerText" | "running"> | null) {
  if (!response) return null;
  const process = response.process.flatMap<{ kind: string; output?: string }>(block => {
    switch (block.kind) {
      case "steps": return block.steps.map(step => step.kind === "thinking"
        ? { kind: "thinking", text: step.text, status: step.status }
        : {
          kind: "tool", toolName: step.toolName, summary: step.text, skill: step.skill,
          status: step.status === "streaming" ? "running" : step.status,
          input: "args" in step && step.args !== undefined ? JSON.stringify(step.args, null, 2) : "input" in step ? step.input : undefined, output: step.output,
        });
      case "note": return [{ kind: block.kind, text: block.text, final: block.final }];
      case "input": return [{ kind: block.kind, text: block.text, messageId: block.messageId,
        replyTo: block.replyTo ?? null, question: block.question ?? null }];
      case "detail": return [{ kind: block.kind, detail: block.detail }];
      case "task": return [];
    }
  });
  return { process, answer: response.answerText, running: response.running };
}

export function sdkTaskCard(snapshot: AgentSessionTaskProcessSnapshot) {
  return visibleTaskCard(registeredTaskResponse(snapshot));
}
