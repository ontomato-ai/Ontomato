import type {
  FeedbackFilters,
  FeedbackRecord,
  FeedbackSourceType,
  FeedbackRating,
  FeedbackPage,
} from "@ontomato/contracts/feedback";
import type { RuntimeRunMessages } from "@ontomato/contracts/agent-runtime";
import {
  getPostgresPool,
  qualifiedTable as table,
} from "../../infrastructure/postgres";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { messageText } from "../../platform/agent-runtime/runtime";
import { tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../utils/assistant-credentials";
import { readPrincipalDirectory } from "../identity/principal-directory";

export interface ListFeedbackOptions {
  domainId?: string;
  userId?: string;
  sourceType?: FeedbackSourceType;
  rating?: FeedbackRating;
  threadId?: string;
  taskId?: string;
  targetIds?: string[];
  feedbackId?: string;
  keyword?: string;
  limit?: number;
  offset?: number;
  /** Every record of the filter, unpaged: the export reads the whole set rather than a page of it. */
  all?: boolean;
  /** The request's language for the record labels and the filter choices. */
  locale?: string;
  viewer: AssistantCredentials;
}

export type FeedbackSelectionOptions = Omit<ListFeedbackOptions, "viewer">;

/** The feedback owner's own row facts before the runtime messages and member names are joined. */
export interface FeedbackRow {
  id: string;
  domainId: string;
  sourceType: FeedbackSourceType;
  targetId: string;
  threadId?: string;
  runId: string;
  rating: FeedbackRating;
  userId: string;
  feedbackText?: string;
  turnKey: string;
  updatedAt: number;
}

export interface FeedbackRowPage {
  rows: FeedbackRow[];
  total: number;
  limit: number;
  offset: number;
  filters: FeedbackFilters;
}

type RuntimeMessages = RuntimeRunMessages[number]["messages"];
export type FeedbackRunMessageMap = ReadonlyMap<string, RuntimeMessages>;

/**
 * The turn the feedback belongs to: the target when it is a turn, or one built from the conversation and its turn
 * number. The admin page used to derive this itself; the owner now answers it.
 */
export function feedbackTurnKey(input: {
  targetId?: string | null;
  threadId?: string | null;
  requestSeq?: number | null;
}): string {
  if (input.targetId?.startsWith("turn.")) return input.targetId;
  if (input.threadId && Number.isInteger(input.requestSeq))
    return `turn.${input.threadId}.${input.requestSeq}`;
  return "";
}

const FEEDBACK_FROM = () =>
  `FROM ${table("assistant_feedback")} f JOIN ${table("assistant_sessions")} s ON s.id=f.session_id JOIN ${table("assistant_turns")} t ON t.id=f.run_id JOIN ${table("assistant_agents")} a ON a.id=s.agent_id`;
const FEEDBACK_WHERE =
  `WHERE s.domain_id=$1 AND ($2::text IS NULL OR s.owner_id=$2) AND ($3::text IS NULL OR f.rating=$3) AND ($4::uuid IS NULL OR f.session_id=$4) AND ($5::text IS NULL OR f.text ILIKE '%'||$5||'%') AND ($6::text IS NULL OR CASE WHEN a.kind='regular' THEN 'qa' ELSE 'analysis_task' END=$6) AND ($7::uuid[] IS NULL OR f.target_id=ANY($7)) AND ($8::uuid IS NULL OR f.run_id=$8) AND ($9::uuid IS NULL OR f.id=$9)`;

function filterParams(
  o: Pick<
    FeedbackSelectionOptions,
    "domainId" | "userId" | "rating" | "threadId" | "keyword" | "sourceType" | "targetIds" | "taskId" | "feedbackId"
  >,
): (string | number | string[] | null)[] {
  return [
    o.domainId ?? null,
    o.userId ?? null,
    o.rating ?? null,
    o.threadId ?? null,
    o.keyword ?? null,
    o.sourceType ?? null,
    o.targetIds ?? null,
    o.taskId ?? null,
    o.feedbackId ?? null,
  ];
}

/** Select the owner's feedback rows without asking any other service for facts. */
export async function selectFeedbackRows(
  o: FeedbackSelectionOptions,
): Promise<FeedbackRowPage> {
  const limit = Math.min(500, Math.max(1, o.limit ?? 20)),
    offset = Math.max(0, o.offset ?? 0);
  const params = filterParams(o);
  let paging = "";
  if (!o.all) {
    params.push(limit, offset);
    paging = " LIMIT $10 OFFSET $11";
  }
  const result = await getPostgresPool().query(
    `SELECT f.*,s.owner_id,s.domain_id,a.kind,t.request_seq,count(*) OVER() AS total ${FEEDBACK_FROM()} ${FEEDBACK_WHERE} ORDER BY f.updated_at DESC,f.id DESC${paging}`,
    params,
  );
  const rows = result.rows.map((row): FeedbackRow => {
    const sourceType = row.kind === "regular" ? "qa" : "analysis_task";
    return {
      id: row.id,
      domainId: row.domain_id,
      sourceType,
      targetId: row.target_id,
      threadId: row.session_id,
      runId: row.run_id,
      rating: row.rating as FeedbackRating,
      userId: row.owner_id,
      feedbackText: row.text,
      turnKey: feedbackTurnKey({
        targetId: row.target_id,
        threadId: row.session_id,
        requestSeq: row.request_seq,
      }),
      updatedAt: new Date(row.updated_at).getTime(),
    };
  });
  return {
    rows,
    total: Number(result.rows[0]?.total ?? 0),
    limit,
    offset,
    filters: feedbackFilters(o.locale),
  };
}

const runKey = (domainId: string, runId: string) => `${domainId}/${runId}`;

/** Read every distinct run's settled messages once per domain; an empty selection makes no runtime call. */
export async function readFeedbackRunMessages(rows: readonly FeedbackRow[]): Promise<FeedbackRunMessageMap> {
  const runIdsByDomain = new Map<string, Set<string>>();
  for (const row of rows) {
    const ids = runIdsByDomain.get(row.domainId) ?? new Set<string>();
    ids.add(row.runId);
    runIdsByDomain.set(row.domainId, ids);
  }
  const messages = new Map<string, RuntimeMessages>();
  for (const [domainId, runIds] of runIdsByDomain) {
    const runs = await new RuntimeClient(domainId).runMessages([...runIds]);
    for (const run of runs) messages.set(runKey(domainId, run.runId), run.messages);
  }
  return messages;
}

export function feedbackUserIds(rows: readonly FeedbackRow[]): string[] {
  return [...new Set(rows.map(row => row.userId))];
}

function completeFeedbackRecordRows(
  rows: readonly FeedbackRow[],
  facts: { runMessages: FeedbackRunMessageMap; userNames: ReadonlyMap<string, string> },
  locale?: string,
): FeedbackRecord[] {
  return rows.map((row): FeedbackRecord => {
    const messages = facts.runMessages.get(runKey(row.domainId, row.runId))!;
    const target = messages.find((m) => m.id === row.targetId);
    const userName = facts.userNames.get(row.userId);
    return {
      id: row.id,
      sourceType: row.sourceType,
      sourceTypeLabel: tForLocale(locale, `api.feedback.sources.${row.sourceType}`),
      targetId: row.targetId,
      threadId: row.threadId,
      taskId: row.runId,
      rating: row.rating,
      ratingLabel: tForLocale(locale, `api.feedback.ratings.${row.rating}`),
      userId: row.userId,
      ...(userName ? { userName } : {}),
      userInput: messageText(
        messages.find((m) => m.message.role === "user")?.message ?? {
          content: "",
        },
      ),
      assistantOutput: target ? messageText(target.message) : undefined,
      feedbackText: row.feedbackText,
      turnKey: row.turnKey,
      updatedAt: row.updatedAt,
    };
  });
}

/** Join the owner's rows with runtime message facts and member names, preserving the owner's row order. */
export function completeFeedbackRows(
  page: FeedbackRowPage,
  facts: { runMessages: FeedbackRunMessageMap; userNames: ReadonlyMap<string, string> },
  locale?: string,
): FeedbackPage {
  return {
    records: completeFeedbackRecordRows(page.rows, facts, locale),
    total: page.total,
    limit: page.limit,
    offset: page.offset,
    filters: page.filters,
  };
}

/** Administration is a projection of assistant feedback, never a second write owner. */
export async function listFeedback(
  o: ListFeedbackOptions,
): Promise<FeedbackPage> {
  const selected = await selectFeedbackRows(o);
  const userNames = new Map<string, string>();
  if (selected.rows.length > 0) {
    const names = await readPrincipalDirectory(o.viewer, { kind: "member", ids: feedbackUserIds(selected.rows) });
    for (const { id, name } of names.options) userNames.set(id, name);
  }
  if (!o.all) {
    const runMessages = await readFeedbackRunMessages(selected.rows);
    return completeFeedbackRows(selected, { runMessages, userNames }, o.locale);
  }
  const records: FeedbackRecord[] = [];
  for (let offset = 0; offset < selected.rows.length; offset += 500) {
    const rows = selected.rows.slice(offset, offset + 500);
    const runMessages = await readFeedbackRunMessages(rows);
    records.push(...completeFeedbackRecordRows(rows, { runMessages, userNames }, o.locale));
  }
  return {
    records,
    total: selected.total,
    limit: selected.limit,
    offset: selected.offset,
    filters: selected.filters,
  };
}

/** Counts feedback rows grouped by one filter dimension while applying search and the other filter. */
export async function countFeedback(o: {
  domainId: string;
  by: "sourceType" | "rating";
  sourceType?: FeedbackSourceType;
  rating?: FeedbackRating;
  keyword?: string;
}): Promise<Record<string, number>> {
  const column =
    o.by === "sourceType"
      ? "CASE WHEN a.kind='regular' THEN 'qa' ELSE 'analysis_task' END"
      : "f.rating";
  const params = filterParams({
    domainId: o.domainId,
    keyword: o.keyword,
    sourceType: o.by === "sourceType" ? undefined : o.sourceType,
    rating: o.by === "rating" ? undefined : o.rating,
  });
  const result = await getPostgresPool().query<{ key: string; count: string }>(
    `SELECT ${column} AS key, count(*)::text AS count ${FEEDBACK_FROM()} ${FEEDBACK_WHERE} GROUP BY 1`,
    params,
  );
  return Object.fromEntries(result.rows.map((row) => [row.key, Number(row.count)]));
}

/** The names, values and display names of the two feedback filters. */
function feedbackFilters(locale: string | undefined): FeedbackFilters {
  return {
    sourceType: {
      label: tForLocale(locale, "api.feedback.filters.sourceType"),
      options: [
        { value: "qa", label: tForLocale(locale, "api.feedback.sources.qa") },
        { value: "analysis_task", label: tForLocale(locale, "api.feedback.sources.analysis_task") },
      ],
    },
    rating: {
      label: tForLocale(locale, "api.feedback.filters.rating"),
      options: [
        { value: "like", label: tForLocale(locale, "api.feedback.ratings.like") },
        { value: "dislike", label: tForLocale(locale, "api.feedback.ratings.dislike") },
      ],
    },
  };
}
