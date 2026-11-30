import { beforeEach, expect, it, vi } from "vitest";
import { HttpError } from "../../../utils/errors";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
const mocks=vi.hoisted(()=>({grant:vi.fn(),resolveExecution:vi.fn(),query:vi.fn(),agent:vi.fn(),session:vi.fn(),turn:vi.fn(),turns:vi.fn(),create:vi.fn(),reserve:vi.fn(),admitted:vi.fn(),settled:vi.fn(),close:vi.fn(),closeAuthoring:vi.fn(),callback:vi.fn(),skills:vi.fn(),request:vi.fn(),run:vi.fn(),open:vi.fn(),links:vi.fn(),scope:vi.fn(),scopeClose:vi.fn(),status:vi.fn(),overview:vi.fn(),record:vi.fn(),recordWindow:vi.fn(),agents:vi.fn(),createSession:vi.fn()}));
vi.mock("../authorization", () => ({ requireAgent: mocks.grant, allowedAgents: async (agents: unknown[]) => agents, agentInVisibilityRange: () => true }));
vi.mock("../execution-setting",()=>({resolveAgentExecution:mocks.resolveExecution}));
vi.mock("../store",()=>({assistantStore:{agent:mocks.agent,agents:mocks.agents,session:mocks.session,turn:mocks.turn,turns:mocks.turns,create:mocks.create,reserve:mocks.reserve,admitted:mocks.admitted,settled:mocks.settled,recordRetrievalScope:mocks.scope,governanceWindow:mocks.record,recordGovernanceWindow:mocks.recordWindow,isBuilderRun:async()=>false}}));
vi.mock("../governance",()=>({closeGovernanceWindow:mocks.close}));
vi.mock("../authoring",()=>({closeAuthoringRun:mocks.closeAuthoring}));
vi.mock("../../../core/skills/registry/manager",()=>({skillRegistryManager:{}}));
vi.mock("../../skills/skill-manager",()=>({skillManager:{},skillReference:vi.fn()}));
vi.mock("../skills",async original=>({...await original<typeof import("../skills")>(),prepareAssistantSkills:mocks.skills}));
vi.mock("../context",()=>({assistantOntologyContext:mocks.overview}));
vi.mock("../ontology-retrieval",()=>({OntologyRetrievalClient:class {open=mocks.open;links=mocks.links;closeScope=mocks.scopeClose;}}));
vi.mock("../prompts",()=>({effectiveSystemPrompt:()=>"Instructions"}));
vi.mock("../../skills/operations",()=>({withDomainSkills:async(_domain:string,fn:()=>Promise<unknown>)=>fn()}));
vi.mock("../../agent-runtime/callback-credential",()=>({callbackCredential:mocks.callback}));
vi.mock("../../agent-host/caller",()=>({openAgentCaller:async()=>({id:runId,domainId:owner.domainId}),restoreAgentCaller:async(_actor:unknown,_domain:string,_allowExpired:boolean,credentials:unknown)=>({owner:{domainId:"domain",userId:"user"},credentials:credentials??{},expiresAt:Date.now()+900_000})}));
vi.mock("../../../config/application",()=>({config:{dataQuery:{baseUrl:"http://ontology"}}}));
vi.mock("../../../config/query-settings",()=>({getQueryTimeoutMs:()=>900_000}));
vi.mock("../../../config/environment",()=>({environment:{agentRuntime:()=>({callbackUrl:"http://workbench"})}}));
vi.mock("../../../infrastructure/postgres",()=>({getPostgresPool:()=>({query:mocks.query}),qualifiedTable:(name:string)=>name}));
vi.mock("../../../infrastructure/postgres-transaction",()=>({transaction:(work:(client:{query:typeof mocks.query})=>unknown)=>work({query:mocks.query})}));
vi.mock("../../../infrastructure/agent-runtime/client",()=>({RuntimeClient:class {request=(path:string,...rest:unknown[])=>mocks.request(path,...rest);run=mocks.run;status=mocks.status;createSession=mocks.createSession;finalReply=async()=>null;session=async()=>({messages:[{id:"22222222-2222-4222-8222-222222222222",runId:null,messageSeq:1,message:{role:"user",content:"Review knowledge",timestamp:1}}]});}}));
vi.mock("../../../platform/agent-runtime/runtime",()=>({messageText:(message:{content:string})=>message.content,answerText:()=>"",runDefinition:(systemPrompt:string,{modelId}:{modelId:string},skills:unknown[])=>({systemPrompt,modelId,skills,sandbox:{limits:{wallTimeMs:900_000}}})}));
import { assistantService } from "../service";
import { assistantScheduleApplication } from "../scheduling";
import { scheduledSessionId } from "../../scheduling/application";
import { agentChannelService } from "../../agent-host/channel";
import { agentHostSendRequestSchema } from "@ontomato/contracts/agent-host";
import type { AgentPrepareRequest } from "@ontomato/contracts/agent-channel";
configureI18n({defaultLocale:"en",appTextLocale:"en",languageSwitchEnabled:false,packs:{en:{messages:en,...enLocaleMeta}}});
const owner={domainId:"domain",userId:"user"},sessionId="11111111-1111-4111-8111-111111111111",runId="22222222-2222-4222-8222-222222222222",agentId="33333333-3333-4333-8333-333333333333";
const skill={namespace:{kind:"provider",provider:"ontology"},name:"knowledge-governance"};
const digest="a".repeat(64);
beforeEach(()=>{
  vi.clearAllMocks();
  mocks.grant.mockResolvedValue(undefined);
  mocks.agent.mockResolvedValue({id:agentId,kind:"custom",execution_user_id:null,enabled:true,class_names:[],skills:[skill],model_selection:{modelId:"provider/model"},enabled_mcp_service_ids:[]});
  const session={id:sessionId,agent_id:agentId,owner_id:"user",domain_id:"domain",workspace_id:null};
  const turn={id:runId,session_id:sessionId,created_at:new Date(),retrieval_scope_id:null,governance_record_id:null,class_names:[]};
  mocks.session.mockResolvedValue(session);mocks.turn.mockResolvedValue(turn);mocks.turns.mockResolvedValue([]);
  mocks.create.mockResolvedValue({row:session});mocks.reserve.mockResolvedValue({row:turn});
  mocks.agents.mockResolvedValue([{id:agentId,kind:"custom",name:"Agent",enabled:true,description:""}]);
  mocks.createSession.mockResolvedValue(undefined);
  mocks.query.mockResolvedValue({rows:[{session_id:sessionId}]});mocks.skills.mockResolvedValue({skills:[{skill,digest}],pageControl:false});mocks.overview.mockResolvedValue("overview");
  mocks.status.mockResolvedValue({resolvedSkills:[{skill}]});mocks.open.mockResolvedValue({id:runId});mocks.links.mockResolvedValue([]);mocks.record.mockResolvedValue(null);
  mocks.callback.mockReturnValue({value:"wbc2.callback"});
  mocks.close.mockResolvedValue(undefined);mocks.admitted.mockResolvedValue(undefined);mocks.settled.mockResolvedValue(undefined);
});
function preparation(): AgentPrepareRequest {return {mode:"run",agent:{providerId:"workbench",agentId},sessionId,runId,inputId:runId,input:{role:"user",content:"Review knowledge",timestamp:1},language:"en",authority:{classNames:[],executionKind:"live"},requestedBy:null,root:{session:{providerId:"workbench",sessionId},runId},actor:{id:runId,domainId:"domain"}};}
it("governance-only preparation registers caller bounds without query preparation or opening a report",async()=>{
  mocks.overview.mockRejectedValue(new Error("Query permission denied"));
  const prepared=await assistantService.prepare(preparation(),owner,{token:"user"});
  expect(prepared.definition).toMatchObject({agentId,modelId:"provider/model",skills:[{skill,digest}]});
  expect(prepared).not.toHaveProperty("environment");
  expect(prepared.businessCallbacks).toMatchObject({
    ontology:{owner: "workbench", credentialHeader: "X-Ontomato-Callback-Credential", pathPrefix: new URL(`http://workbench/api/assistant/executions/${runId}/ontology`).pathname, baseUrl:`http://workbench/api/assistant/executions/${runId}/ontology`,credential:"wbc2.callback"},
    governance:{owner: "workbench", credentialHeader: "X-Ontomato-Callback-Credential", pathPrefix: new URL(`http://workbench/api/assistant/sessions/${sessionId}/governance-window`).pathname, baseUrl:`http://workbench/api/assistant/sessions/${sessionId}/governance-window`,credential:"wbc2.callback"},
  });
  expect(mocks.callback).toHaveBeenCalledWith(expect.objectContaining({
    scope: { purpose: "governance", sessionId },
    expiresAt: new Date((await mocks.turn()).created_at).getTime()+900_000,
  }));
  expect(mocks.overview).not.toHaveBeenCalled();expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({continuationIds:[],recentUserMessages:[],executionUserId:null}),{token:"user"});expect(mocks.recordWindow).not.toHaveBeenCalled();
});
it("carries the displayed page placement into human preparation and prompts with the checked placement", async () => {
  const pageSkillContext = {
    applicationId: "ontology", entryKey: "knowledge-use", pageKey: "knowledge", useId: "knowledge-use",
    panelId: "panel-a", path: "/ontology/knowledge", memberPath: [],
  };
  const currentPage = pageSkillContext;
  const credentials = { token: "human" };
  const message = "Use the shown panel";
  const input = agentHostSendRequestSchema.parse({ message, pageSkillContext });
  mocks.request.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
    delivery: { messageId: runId, sessionRef: { providerId: "workbench", sessionId }, runId, delivery: "run", status: "starting" },
    input: { id: runId, runId, messageSeq: 1, contextSeq: null, message: { role: "user", content: message, timestamp: 1 } },
    pendingQuestions: [], replayed: false,
  });
  await assistantService.send(sessionId, runId, input, owner, credentials, "human");
  const [, , request] = mocks.request.mock.calls[1];
  expect(request.context).toEqual({ pageSkillContext });
  const prepare = { ...preparation(), ...request.channel, input: request.input, context: request.context };
  mocks.skills.mockResolvedValueOnce({ skills: [{ skill, digest }], pageControl: true, currentPage });
  const { assistantStore: actualStore } = await vi.importActual<typeof import("../store")>("../store");
  mocks.admitted.mockImplementationOnce(actualStore.admitted);
  mocks.query.mockImplementation(async (sql: string) => sql.includes("UPDATE assistant_turns SET admitted=true")
    ? { rowCount: 1, rows: [{ session_id: sessionId }] } : { rows: [{ session_id: sessionId }] });
  const result = await agentChannelService.prepare(prepare, owner.domainId, credentials);
  if (!("definition" in result)) throw new Error("Expected the run preparation receipt");
  expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("UPDATE assistant_sessions SET title=CASE"), [sessionId, message, runId]);
  expect(mocks.skills).toHaveBeenCalledWith(owner.domainId, expect.anything(), { ...credentials, locale: "en" }, pageSkillContext, owner.userId);
  expect(result.definition.systemPrompt).toContain(JSON.stringify(currentPage));
  const resumed = await assistantService.prepare({ ...prepare, runId: agentId }, owner, credentials);
  expect(mocks.skills).toHaveBeenLastCalledWith(owner.domainId, expect.anything(), credentials, undefined, owner.userId);
  expect(resumed.definition.systemPrompt).not.toContain(currentPage.path);
});
it.each(["interactive", "automation", "older automation"] as const)("uses the expected identity for %s preparation", async mode => {
  const agent = await mocks.agent();
  const defaultUser = "automation-user";
  mocks.agent.mockResolvedValue({ ...agent, execution_user_id: defaultUser });
  mocks.resolveExecution.mockResolvedValue({ credentials: { apiKey: "automation-key" } });
  const request = preparation();
  if (mode === "interactive") request.userRecipient = { session: request.root.session, actor: request.actor };
  if (mode === "automation") request.userRecipient = null;

  const credentials = { token: "logged-in-user" };
  const prepared = await assistantService.prepare(request, owner, credentials);
  const executionUserId = mode === "interactive" ? null : defaultUser;
  expect(prepared.executionActor).toEqual(executionUserId === null ? null : { userId: defaultUser, domainId: owner.domainId });
  expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ executionUserId }), credentials);
  if (mode === "interactive") expect(mocks.resolveExecution).not.toHaveBeenCalled();
  else expect(mocks.resolveExecution).toHaveBeenCalledWith({ id: agent.id, execution_user_id: defaultUser }, owner, credentials);
});

it.each([
  { kind: "live" as const, offered: "parent-account", userRecipient: false, runsAs: "agent-account" },
  { kind: "live" as const, offered: "parent-account", userRecipient: true, runsAs: null },
  { kind: "preview" as const, offered: "parent-account", userRecipient: false, runsAs: "parent-account" },
  { kind: "preview" as const, offered: "parent-account", userRecipient: true, runsAs: "parent-account" },
  { kind: "preview" as const, offered: null, userRecipient: false, runsAs: null },
])("runs a $kind delegated or continued run offered $offered as $runsAs", async ({ kind, offered, userRecipient, runsAs }) => {
  const agent = await mocks.agent();
  mocks.agent.mockResolvedValue({ ...agent, execution_user_id: "agent-account" });
  mocks.resolveExecution.mockResolvedValue({ credentials: { apiKey: "resolved-key" } });
  // A live run, delegated or continuing a conversation that ran as another account before the agent's configuration
  // changed, runs as this agent's current configuration; a preview's keeps the account the runtime binds.
  const request = { ...preparation(), authority: { classNames: [], executionKind: kind },
    executionActor: offered === null ? null : { userId: offered, domainId: owner.domainId } };
  if (userRecipient) request.userRecipient = { session: request.root.session, actor: request.actor };
  const credentials = { token: "logged-in-user" };
  const prepared = await assistantService.prepare(request, owner, credentials);
  expect(prepared.executionActor).toEqual(runsAs === null ? null : { userId: runsAs, domainId: owner.domainId });
  expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ executionUserId: runsAs }), credentials);
  if (runsAs === null) expect(mocks.resolveExecution).not.toHaveBeenCalled();
  else expect(mocks.resolveExecution).toHaveBeenCalledWith({ id: agent.id, execution_user_id: runsAs }, owner, credentials);
});
it("the selected query skill opens and records its actual scope regardless of preset kind",async()=>{
  const querySkill={namespace:{kind:"provider",provider:"ontology"},name:"ontology-query"};
  const agent=await mocks.agent();mocks.agent.mockResolvedValue({...agent,kind:"knowledge-governance",skills:[querySkill]});mocks.skills.mockResolvedValue({skills:[{skill:querySkill,digest}],pageControl:false});
  const prepared=await assistantService.prepare(preparation(),owner,{token:"user"});
  expect(prepared).not.toHaveProperty("environment");
  expect(mocks.overview).toHaveBeenCalled();expect(mocks.scope).toHaveBeenCalledWith(runId,owner,runId);
});
it("a failed scope opening never records an opened scope",async()=>{
  const querySkill={namespace:{kind:"provider",provider:"ontology"},name:"ontology-query"};
  mocks.skills.mockResolvedValue({skills:[{skill:querySkill,digest}],pageControl:false});mocks.open.mockRejectedValue(new Error("admission failed"));
  await expect(assistantService.prepare(preparation(),owner,{token:"user"})).rejects.toThrow("admission failed");
  expect(mocks.scope).not.toHaveBeenCalled();
});
it("cancellation follows the round's saved scope after definition skills change",async()=>{
  mocks.turn.mockResolvedValue({id:runId,session_id:sessionId,retrieval_scope_id:runId});
  await assistantService.cancelScope(runId,owner,{token:"user"});
  expect(mocks.scopeClose).toHaveBeenCalledWith({token:"user"});
  mocks.scopeClose.mockClear();mocks.turn.mockResolvedValue({id:runId,session_id:sessionId,retrieval_scope_id:null});
  await assistantService.cancelScope(runId,owner,{token:"user"});expect(mocks.scopeClose).not.toHaveBeenCalled();
});
it("closes the Java gate before asking the runtime to stop",async()=>{
  let authoringClosed=false,governanceClosed=false;
  mocks.closeAuthoring.mockImplementation(async()=>{authoringClosed=true;});
  mocks.close.mockImplementation(async()=>{governanceClosed=true;});
  mocks.request.mockImplementation(async()=>{expect(authoringClosed && governanceClosed).toBe(true);});
  mocks.run.mockRejectedValue(new HttpError(404,"not admitted"));
  await expect(assistantService.cancel(sessionId,runId,owner,{token:"user"})).resolves.toEqual({run:null});
  expect(mocks.close).toHaveBeenCalledWith(runId,owner);
  expect(mocks.closeAuthoring).toHaveBeenCalledWith(runId,sessionId,owner,"cancelled");
});
it("provider and scheduled results link to the conversation instead of a governance report page",async()=>{
  mocks.record.mockImplementation(async id=>id===runId?agentId:null);mocks.run.mockResolvedValue({run:{id:runId,sessionId,status:"running",stopReason:null},messages:[],artifacts:[]});
  const result=await agentChannelService.read({actor:{id:runId,domainId:"domain"},execution:{session:{providerId:"workbench",sessionId},runId}},"domain");
  expect(result).toMatchObject({process:{mode:"inline",runtimeSessionId:sessionId,runtimeRunId:runId},results:[]});
  mocks.status.mockResolvedValue({id:runId,sessionId,status:"stopped",stopReason:"stop"});
  const input={taskId:agentId,runId,owner,handle:{sessionId}};
  const object = {className:"platform:AgentSession",primaryKey:sessionId};
  expect((await assistantScheduleApplication.status(input)).resultLink).toEqual({appId:"agents",path:`/agents/chat?sessionId=${sessionId}`,object});

  const recoveredSessionId = scheduledSessionId(runId);
  mocks.turn.mockResolvedValueOnce({id:runId,session_id:recoveredSessionId,created_at:new Date(),retrieval_scope_id:null,governance_record_id:null,class_names:[]});
  mocks.status.mockResolvedValueOnce({id:runId,sessionId:recoveredSessionId,status:"stopped",stopReason:"stop"});
  expect((await assistantScheduleApplication.status({...input,handle:null})).resultLink).toEqual({
    appId:"agents",path:`/agents/chat?sessionId=${recoveredSessionId}`,object:{...object,primaryKey:recoveredSessionId},
  });
});

it("a scheduled start links the structured conversation object it admitted",async()=>{
  const scheduled=scheduledSessionId(runId),at=new Date(),session={id:scheduled,agent_id:agentId,owner_id:"user",domain_id:"domain",workspace_id:null,application_id:"agents",title:"Scheduled review",origin:"scheduled",created_at:at,updated_at:at};
  mocks.session.mockResolvedValue(session);
  mocks.create.mockResolvedValue({row:session,replayed:false});
  mocks.request.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
    delivery:{messageId:runId,sessionRef:{providerId:"workbench",sessionId:scheduled},runId,delivery:"run",status:"starting"},
    input:{id:runId,runId,messageSeq:1,contextSeq:null,message:{role:"user",content:"Review knowledge",timestamp:1}},
    pendingQuestions:[],replayed:false,
  });
  const result=await assistantScheduleApplication.start({
    title:"Scheduled review",appId:"agents",content:{agentId,instruction:"Review knowledge"},formRevision:"agents-v1",
    timeZone:"UTC",taskId:"task",runId,locale:"en",trigger:"manual",scheduledAt:null,admittedAt:new Date().toISOString(),
  },{owner,credentials:{token:"user",locale:"en"}});
  expect(mocks.createSession).toHaveBeenCalledWith(scheduled,undefined);
  expect(result.resultLink).toEqual({
    appId:"agents",path:`/agents/chat?sessionId=${scheduled}`,object:{className:"platform:AgentSession",primaryKey:scheduled},
  });
});

it("steering a governance-only run does not turn its registered caller scope into query preparation",async()=>{
 mocks.turn.mockResolvedValue({id:runId,session_id:sessionId,retrieval_scope_id:runId});
 mocks.agent.mockResolvedValue({ id: agentId, kind: "custom", enabled: true, class_names: [] });
 await expect(agentChannelService.prepare({...preparation(),mode:"steer"},"domain")).resolves.toEqual({accepted:true});
 expect(mocks.overview).not.toHaveBeenCalled();
});


it("refuses a revoked agent on both session creation and continuation before writing", async () => {
  mocks.grant.mockRejectedValue(new HttpError(403, "Product use Grant required", "PRODUCT_FORBIDDEN"));
  const credentials = { token: "user" };
  await expect(assistantService.create(sessionId, owner, { agentId }, credentials))
    .rejects.toMatchObject({ status: 403, code: "PRODUCT_FORBIDDEN" });
  await expect(assistantService.send(sessionId, runId, { message: "Continue" }, owner, credentials, "human"))
    .rejects.toMatchObject({ status: 403, code: "PRODUCT_FORBIDDEN" });
  expect(mocks.grant).toHaveBeenCalledWith(expect.objectContaining({ id: agentId }), "USE", credentials);
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.request).not.toHaveBeenCalled();
});
