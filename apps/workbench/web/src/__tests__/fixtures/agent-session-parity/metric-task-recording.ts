import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RuntimeCursor } from "@ontomato/contracts/agent-runtime-events";
import { runtimeCursorSchema } from "@ontomato/contracts/agent-runtime-values";
import {
  productPanelLiveReadFrameSchema,
  productPanelReadBatchRequestSchema,
  productPanelReadBatchResponseSchema,
} from "@ontomato/contracts/panel-host";

export const metricTaskRecordingDirectory = process.env.ONTOMATO_AGENT_SESSION_PARITY_METRIC_TASK;

type MetricRow = { level: string; count: number };
type WithheldTaskPayload = Record<string, unknown> & { notifications: unknown[] };
type StoredDelegation = {
  taskId: string; requestedBySession: string; requestedByRun: string;
  childSessionId: string; agentId: string; agentName: string;
  agentNamePresent: boolean; agentNameType: string;
  titlePresent: boolean; titleType: string; titleCharacters: number;
};
type CapturedRead = {
  old: { http: number; request: { method: string; path: string }; data: WithheldTaskPayload };
  public: { http: number; request: { body: unknown }; data: unknown };
};
type MetricTaskCapture = {
  build: { version: string };
  sessionId: string;
  parentRunId: string;
  taskId: string;
  parentCursor: RuntimeCursor;
  childCursor: RuntimeCursor;
  provider: string;
  persisted: StoredDelegation;
  firstRead: CapturedRead;
  terminalRead: CapturedRead;
  privateFrames: Array<{ frame: WithheldTaskPayload }>;
  publicValueFrames: Array<{ frame: unknown }>;
  metricReceipt: string;
  metricRows: MetricRow[];
};

function taskPayload({ notifications, ...payload }: WithheldTaskPayload) {
  // The reviewed export uses these opaque strings in place of private notifications. The card does
  // not consume notifications. Leave the remaining payload for the original decoder to validate.
  if (!Array.isArray(notifications) || notifications.some(entry => entry !== "[private entry withheld]")) {
    throw new Error("Expected the reviewed MetricView task notification redactions");
  }
  return payload;
}

function readStage({ old, public: read }: CapturedRead) {
  if (old.http !== 200 || old.request.method !== "GET" || read.http !== 200) {
    throw new Error("Expected successful recorded task GET and read-batch receipts");
  }
  return {
    oldPath: old.request.path,
    oldData: taskPayload(old.data),
    binding: productPanelReadBatchRequestSchema.parse(read.request.body).reads,
    results: productPanelReadBatchResponseSchema.parse(read.data).results,
  };
}

export function loadMetricTaskRecording(directory: string) {
  function read<T>(name: string): T {
    return JSON.parse(readFileSync(resolve(directory, name), "utf8")) as T;
  }
  const data = read<MetricTaskCapture>("06b最小同任务输入.json");
  const capture = {
    ...data,
    firstRead: readStage(data.firstRead),
    terminalRead: readStage(data.terminalRead),
    parentCursor: runtimeCursorSchema.parse(data.parentCursor),
    childCursor: runtimeCursorSchema.parse(data.childCursor),
    privateFrames: data.privateFrames.map(({ frame }) => taskPayload(frame)),
    publicValueFrames: data.publicValueFrames.map(({ frame }) => productPanelLiveReadFrameSchema.parse(frame)),
  };
  const storage = read<{
    delegates: StoredDelegation[];
    candidates: Array<{ run_id: string; method: string; call_id: string; tool_error: string; known_metric_id_in_args: boolean }>;
  }>("第二轮存储和指标执行.json");
  const childProcess = read<{
    http: number; run: string; status: string; cursor: RuntimeCursor;
    filtered: Array<{
      callId: string; error: boolean;
      items: Array<{ knownId: boolean; knownRevision: boolean; receipt?: string; aggregateRows: MetricRow[] }>;
    }>;
  }>("子任务指标结果窄摘.json");
  return { capture, storage, childProcess };
}
