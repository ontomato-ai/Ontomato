import type { AgentSessionTaskProcessSnapshot } from "@ontomato/contracts/agent-session-read-values";
import type { ResponseItem } from "../../../../../../../packages/agent-shell-ui/src/view";

// The inline TaskProcess renders this response's steps and final Markdown. Unlike the surrounding conversation, it
// does not display the initial request, detached notifications, usage, time footer, artifact previews or nested cards.
// Keep text and expansion strings intact. Layout and the expansion toggle's own state are outside the value comparison.
export function originalTaskCard(response: ResponseItem | null) {
  if (!response) return null;
  const process = response.process.flatMap((block): unknown[] => {
    switch (block.kind) {
      case "steps": return block.steps.map(step => step.kind === "thinking"
        ? { kind: "thinking", text: step.text, status: step.status }
        : {
          kind: "tool", toolName: step.toolName, summary: step.text, skill: step.skill,
          status: step.status === "streaming" ? "running" : step.status,
          input: JSON.stringify(step.args, null, 2), output: step.output,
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
  const { run, messages, pendingMessages } = snapshot;
  if (!messages.length && !pendingMessages.length && !run.process.some(entry => entry.kind !== "input")) return null;
  const running = run.status === "running";
  const process = run.process.map(entry => {
    switch (entry.kind) {
      case "note": return { kind: entry.kind, text: entry.text, final: entry.final };
      case "thinking": return { kind: entry.kind, text: entry.text, status: entry.status };
      case "toolPreparing": return { kind: "tool", toolName: "", summary: "", skill: null,
        status: running ? "running" : "unknown", input: "{}", output: "" };
      case "tool": return { kind: entry.kind, toolName: entry.toolName, summary: entry.text, skill: entry.skill,
        status: entry.status, input: entry.input, output: entry.output };
      case "detail": return { kind: entry.kind, detail: entry.detail };
      case "input": return { kind: entry.kind, text: entry.text, messageId: entry.messageId,
        replyTo: entry.replyTo ?? null, question: entry.question ?? null };
    }
  });
  const answer = messages.find(row => row.id === run.answerMessageId)?.message.content
    .flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n").trim() ?? "";
  return { process, answer, running };
}
