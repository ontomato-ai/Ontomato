# Common agent host proxy

Approved 2026-10-28. [src/agent-host.ts](src/agent-host.ts) owns the shell-facing
schemas/types (`@ontomato/contracts/agent-host`). Every application host implements
these same shapes under its own prefix. Paths below are **relative to that prefix**;
`S` = `/sessions/:sessionId`, `R` = `S/runs/:runId`, `F` = `S/artifacts/:artifactId`.
Multiple surfaces within a host use distinct mount prefixes; no surface/workbench
identifier is carried in these shapes or query parameters.
No renderer, feedback, dataset or editable-definition fields belong here.

[Domain skills](domain-skills.md) adds `resolvedSkills` to the read-only run
projection, using the runtime's stored namespace/name/digest/description.

| Method/path | Input | Output (200 unless listed) |
| --- | --- | --- |
| GET `/agents` | — | `AgentHostAgentList` |
| GET `/sessions` | `agentId`, optional opaque cursor/limit (30 default, 100 max) | `AgentHostSessionPage` |
| `/sessions/run-events` subscription | optional `viewId` | Lifecycle notices and live view events for the caller |
| POST `/sessions/status` | `AgentHostSessionStatusRequest` (`{sessionIds}`) | `AgentHostSessionRunSnapshot` |
| POST `/sessions` | `AgentHostCreateSession` | 201 `AgentHostCreateSessionResponse` |
| GET `S` | — | `AgentHostSessionSnapshot` for complete evidence/history consumers |
| DELETE `S` | — | 204; active run: 409 `SESSION_BUSY` |
| POST `S/runs` | `AgentHostSendRequest` (`{message,replyTo?}`) | 202 `AgentHostSendResult` |
| GET `R` | — | `AgentHostRunSnapshot` |
| POST `R/cancel` | `{}`, including owned unadmitted intent | `AgentHostCancelResponse` |
| GET `R/artifacts/resolve` | workspace-relative `path` | `AgentHostArtifactResolution` |
| GET `F` | — | existing `RuntimeArtifact` |
| GET `F/content` | optional `download=1` | immutable bytes |

The registered conversation panel reads history and observes replies through the session owner.
The released observe host also serves paged history and per-run event subscriptions for its external clients.
See [observe diagnosis](ops-diagnosis.md).

Use the host's existing authentication, API base and language. The host checks
verified identity, domain and resource access; the browser receives no runtime
service credential, environment or system prompt. Inaccessible/deleted resources
return 404, with no host deletion tombstones. Creation requires UUID
`Idempotency-Key`: a session creation key is its session ID; a send key identifies the
received input. Matching retries return the same receipt; changed input returns 409
`IDEMPOTENCY_CONFLICT`. The shared client exposes `send`, never assumes a new run,
and receives `{delivery,input,snapshot,pendingQuestions,replayed}`. Delivery carries
`messageId/sessionRef/runId`, `delivery: "steer" | "run"` and
`status: "starting" | "running"`. Preparing executions have no snapshot; only a newly
admitted round includes one. A send into an open or preparing run joins that execution;
after its loop is sealed it belongs to the next intent. Steer creates no host turn and
does not change latestRun or emit a new run_started notice.

Clarification answers use replyTo on the same send endpoint. The authenticated host
marks their source as user; agent/external answers retain their actual source.
Session/history/run snapshots include the complete session-level pendingQuestions,
independent of the loaded history window. Each question has requestId/source/message/
defaultAssumption and optional options (`label/description?/isDefault`, exactly one
default). A pending_questions_changed run event replaces this projection. A question
is pending until an answer receipt references it; skipping it is local UI state.
Outgoing questions addressed to the user are never consumed by their own agent.

`AgentHostSession.latestRun` names the session's latest run as
`{id,status,stopReason}` only, so a list page costs one status read rather than one
full run read per row; the run's body arrives with `AgentHostSessionHistory` or
`AgentHostSessionSnapshot`. Hosts project a run into that shape whenever they build
a session row, including the row returned by session creation.

The two list routes are user-level and accept no agent, workspace or other list
selector. A logical `/sessions/run-events` subscription carries JSON lifecycle notices
without a cursor. A supplied `viewId` also binds the host’s live presentation frames
to that subscription until it closes.
The upstream `ready` is forwarded only after the runtime registered the subscription.
Later `run_started`/`run_stopped` frames carry `sessionId` and `runId` only and are
forwarded only while the entry's existing session read rule allows that caller;
unreadable sessions are dropped and nothing is replayed. `POST /sessions/status`
returns only the requested sessions this caller may read, in request order; IDs that
are missing or hidden are dropped without an error, and all-unreadable or empty input
gives an empty list. `latestRun:null` only means a readable session has no run yet.
After `ready` or a notice the shell reads this snapshot; a send response and the
currently open conversation do not write list state.

Sessions retain their agent and may carry `origin`: absent or `user` when the user
started them, `scheduled` when one of the user's scheduled tasks did (workbench
assistant only); the shell marks the latter in the list.
Session lists sort by descending `(updatedAt,id)` with
keyset cursors; agent lists use host display order. Disabled agents remain visible
for history but cannot start new execution (409 `AGENT_DISABLED`). New titles are
empty; the first accepted user message becomes the verbatim title, truncated only
for display. No model title or suggestions are required by this contract.

Snapshots include the run's admitted `resolvedSkills: RuntimeRegisteredSkill[]`
(namespace/name/digest/description) and preserve PI messages, tools, files and
`running/stopped`, `stopReason`,
`errorMessage`. Merge by stable message ID, retain messageSeq as the receipt/history
cursor and use contextSeq for consumed display order; replace partials. input_received
records receipt before the same message is assigned to a run at message_end. A run
can contain several user inputs inside one response.
Run subscriptions carry JSON `AgentHostStreamFrame` values. Event frames carry their
sequence in the run cursor. Preserve IDs, cursors and deltas.
Broken transport resumes from the last applied event cursor. On snapshot_required,
the conversation shell repairs the missing history range and the current live remainder
before resuming; a task's process retains its run-local snapshot recovery. A stopped final snapshot needs no stream. Disconnect never cancels. Cancel
stops owned work and returns a stopped run, or null if admission was prevented.
HTTP errors never invent PI state; stop may be an ordinary question.

## Conversation history window

`session-history.ts` owns the shared request, cursor and page-boundary contract.
Runtime selects the page; hosts authenticate the session and project only their
own session metadata. Both the workbench
assistant (and operations diagnosis) and ontology knowledge governance expose
this route. Model context, evidence and full exports keep their complete reads.

Without cursors, history opens at the tail. It counts user/assistant messages,
aims for at least 50 messages across at least two admitted Runs, and stops at a
Run boundary. The hard cap is 500 counted messages; a longer Run spans pages,
which merge back into the same response by run/message ID. Tool results accompany
the selected interval but do not consume the message budget. System messages do
not leave this read model. History exhaustion may end below the minima.

`before` reads an older page. `after` repairs a forward gap; the first response
captures `throughCursor`, and further repair pages carry it until `nextCursor`
is null. Cursors are session-bound positions, not credentials. `runId` includes
the previously subscribed run's status during repair even if it has no missing
message. Every query still checks host/domain/session access.

Only the initial tail/repair response supplies `latestRun`'s live cut: settled
messages are absent except consumed inputs, which update receipts already seen before
consumption; artifacts are absent, and tool executions include only the
remainder not yet represented by settled tool-result messages. History body
messages appear once. Later repair pages carry durable bodies through the fixed
cut, not another live baseline. Their session header can be current while their
message/run entries remain restricted to the requested range.

The shell merges durable messages by ID/sequence and then replaces pending state
from the captured live cut before subscribing. Ordinary event-sequence gaps are
legal and are not interpreted as lost messages. `snapshot_required` is the repair
signal; unavailable transient deltas are not claimed as durable replay. Loading
older pages preserves newer live state and the scroll position. Reopening reads
from the server; there is no browser persistence or alternate history store.

Resolve paths by **(runId,path)**: final version when stopped, current version while
running, including the inherited session baseline. Null means no registered file.
No per-message boundary is introduced. Content uses media type/length/hash ETag,
nosniff, safe download names and attachment disposition for HTML. Rendering follows
[agent-artifact-markdown.md](agent-artifact-markdown.md), owned by the frontend.

Errors are `AgentHostError`: `{error:{code,message},correlationId}`. Standard codes:
400 INVALID_REQUEST, 401 UNAUTHENTICATED, 403 FORBIDDEN, 404 NOT_FOUND, the 409 codes
above, 503 DEPENDENCY_UNAVAILABLE. Never substitute empty history for failed reads;
public errors contain no credentials or stacks. Business actions use host action
slots and separate contracts, without extending this proxy protocol.

## Workbench browser transport

Workbench tabs share one physical `GET /api/browser-events` SSE connection under
the edition’s current request identity (enterprise credentials or public anonymous identity). The response supplies a connection ID.
The Workbench transport registers individual subscriptions by POSTing to the host
paths above with the connection and subscription headers defined in
[`browser-events.ts`](src/browser-events.ts). Each host applies its existing access
rules. The physical stream delivers `subscribed`, `data` and `end` frames tagged
with the subscription ID. Transport registration is separate from the upstream
`ready` notice. `DELETE /api/browser-events/:subscriptionId` with the connection
header closes that subscription only. Closing the connection releases all of its
subscriptions. SDK applications use the same transport through their platform host.
