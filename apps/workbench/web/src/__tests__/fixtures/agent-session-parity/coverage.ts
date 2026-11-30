import type { AgentHostRunSnapshot } from "@ontomato/contracts/agent-host";
import { cursorKey, recordedEvents, referenceCuts, type Recording, type RunRecording } from "./recordings";

type Boundary = {
  name: string;
  whyMissing: string;
  alternative?: { test: string; covers: string };
  matches: (cut: AgentHostRunSnapshot, run: RunRecording, capture: Recording) => boolean;
};

const sdk = "packages/apps-sdk/src/chat/__tests__/session-read.node-test.mjs";
const owner = "packages/workbench-server/src/services/product-panels/__tests__/agent-session-live-reads.test.ts";

function pendingPart(cut: AgentHostRunSnapshot, type: "text" | "thinking") {
  return cut.run.status === "running" && cut.pendingMessages.some(entry => entry.message.role === "assistant"
    && entry.message.content.some(part => part.type === "text" && type === "text" ? Boolean(part.text)
      : part.type === "thinking" && type === "thinking" && Boolean(part.thinking)));
}

const boundaries: Boundary[] = [
  {
    name: "正文输出中",
    whyMissing: "没有正在输出正文的真实 pendingMessages 快照",
    alternative: {
      test: `${sdk} › merges public message deltas at their original indices across sequence gaps`,
      covers: "已有正文增量在同一原始块索引追加，重复帧不重复生效，再由完成消息接管",
    },
    matches: cut => pendingPart(cut, "text"),
  },
  {
    name: "思考中",
    whyMissing: "公开录制中的思考帧可被省略，完结消息不能代替未完思考的快照",
    alternative: {
      test: `${sdk} › settles an in-progress message from a cut and removes only its final answer from the process`,
      covers: "替换截面与直接输入对同一思考增量显示一致，最终答案移出过程但保留思考",
    },
    matches: (cut, run) => pendingPart(cut, "thinking") || (cut.run.status === "running"
      && cut.pendingMessages.some(entry => entry.message.role === "assistant" && entry.message.content.some(part => part.type === "thinking"))
      && run.checkpoints.some(({ snapshot, provenance }) => cursorKey(snapshot.cursor) === cursorKey(cut.cursor)
        && provenance.kind === "recorded" && provenance.observedBoundary === "thinking")),
  },
  {
    name: "工具刚开始",
    whyMissing: "没有工具开始帧同一 cursor 的真实运行中快照",
    alternative: {
      test: `${owner} › keeps the opening question outside the process and a running tool in progress`,
      covers: "历史截面保留运行中工具状态，开篇输入不混入过程",
    },
    matches: (cut, run) => recordedEvents(run).some(({ cursor, event }) => cursorKey(cursor) === cursorKey(cut.cursor)
      && event.type === "tool_execution_start"
      && cut.toolExecutions.some(tool => tool.toolCallId === event.toolCallId && tool.status === "running")),
  },
  {
    name: "工具执行中有部分结果",
    whyMissing: "没有部分输出帧之后且该工具仍在运行的真实快照",
    alternative: {
      test: `${owner} › keeps a tool update valid after reopening after its start`,
      covers: "正常 reply 重开后仍向消费者交付工具入参与部分输出",
    },
    matches: (cut, run) => recordedEvents(run).some(({ cursor, event }) => cursor.seq <= cut.cursor.seq
      && event.type === "tool_execution_update" && Boolean(event.partialResult.text)
      && cut.toolExecutions.some(tool => tool.toolCallId === event.toolCallId && tool.status === "running")),
  },
  {
    name: "工具结束后",
    whyMissing: "没有实际工具结束结果所在的快照",
    alternative: {
      test: `${sdk} › keeps the first tool position, name and displayed input when a reopened observation gives only the result`,
      covers: "结束事件只带结果时，首位置、名称、展开入参与最终输出均保留",
    },
    matches: cut => cut.toolExecutions.some(tool => tool.status !== "running" && tool.result !== null),
  },
  {
    name: "待答提问",
    whyMissing: "没有还在等待选择、含非空选项的真实快照",
    matches: cut => cut.pendingQuestions.some(question => question.options?.length),
  },
  {
    name: "协作任务进行中",
    whyMissing: "06 真实任务 GET 已含 running 委派任务，但 GET 无父应答游标，缺可对齐到同一运行切点的正式任务事实",
    matches: (cut, _run, capture) => cut.run.status === "running" && capture.taskSnapshots.some(entry =>
      cursorKey(entry.at) === cursorKey(cut.cursor)
      && entry.snapshot.tasks.some(task => task.root.runId === cut.run.id && task.kind === "agent" && task.status === "running")),
  },
  {
    name: "中途停止后",
    whyMissing: "缺已发起真实停止、运行终态为 aborted 的快照",
    matches: (cut, run, capture) => capture.scenario === "stop"
      && run.initialSnapshot.run.status === "running" && cut.run.status === "stopped" && cut.run.stopReason === "aborted",
  },
  {
    name: "出错后",
    whyMissing: "3010 实录同位工具失败 seq299，父运行仍正常结束；缺真正的运行 error 终态",
    alternative: {
      test: "agent-session-read-parity.parity.ts › compares a local runtime run error through history, live, reconnect and replacement (not a 128 recording)",
      covers: "本机 Runtime 受控 adapter、无服务，非 128 实录；原终止帧/快照经正式回复属主、实际 SDK 与旧归并核对终止原因、错误正文和结束时间；Runtime 历史经 Workbench 会话展示元数据 seam 注入正式历史属主",
    },
    matches: cut => cut.run.status === "stopped" && cut.run.stopReason === "error" && Boolean(cut.run.errorMessage),
  },
  {
    name: "运行中再发后",
    whyMissing: "缺第二次实际发送被接受后的运行中截面和输入定位",
    matches: (cut, run, capture) => capture.scenario === "input-during-run" && capture.acceptedSends.length > 1
      && cut.run.status === "running" && recordedEvents(run).some(({ cursor, event }) =>
        cursor.seq <= cut.cursor.seq && event.type === "input_received"
        && cut.messages.some(message => message.id === event.messageId)),
  },
  {
    name: "替换快照后",
    whyMissing: "缺可作为同一游标替换的新截面",
    alternative: {
      test: `${owner} › answers snapshot_required with an authoritative filtered snapshot and resubscribes from its new position`,
      covers: "注册回复读收到 snapshot_required，从真实运行时边界获取替换数据并从替换游标重新订阅",
    },
    // Coverage is input availability. The end-to-end replacement comparison reports its own verdict.
    matches: (cut, run) => cut.cursor.seq > run.initialSnapshot.cursor.seq,
  },
];

export function coverageLedger(captures: Recording[]) {
  return boundaries.map(boundary => {
    const real: Array<{ scenario: string; cursor: string; source: string }> = [];
    for (const capture of captures) {
      for (const run of capture.runs) {
        for (const cut of referenceCuts(run)) {
          if (boundary.matches(cut, run, capture)) {
            real.push({ scenario: capture.scenario, cursor: cursorKey(cut.cursor), source: capture.source });
          }
        }
      }
    }
    const unique = [...new Map(real.map(entry => [entry.cursor, entry])).values()];
    return {
      name: boundary.name,
      actual: unique,
      ...(unique.length ? {} : { missing: boundary.whyMissing, alternative: boundary.alternative }),
      blocked: unique.length === 0 && !boundary.alternative,
    };
  });
}
