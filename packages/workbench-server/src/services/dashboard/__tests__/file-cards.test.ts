import {beforeEach,expect,it,vi} from "vitest";
vi.mock("../../../i18n",()=>({t:(key:string)=>key,tApp:(key:string)=>key}));
const mocks=vi.hoisted(()=>({owned:vi.fn(),get:vi.fn(),save:vi.fn(),create:vi.fn(),prepare:vi.fn(),plan:vi.fn(),describe:vi.fn(),metricClient:vi.fn()}));
vi.mock("../store",()=>({getDashboard:mocks.get,saveDashboard:mocks.save,createDashboard:mocks.create,deleteDashboard:vi.fn()}));
vi.mock("../../../infrastructure/postgres-transaction",()=>({transaction:(action:(client:object)=>unknown)=>action({})}));
vi.mock("../access",async()=>({...await vi.importActual<typeof import("../access")>("../access"),getOwnedDashboard:mocks.owned}));
vi.mock("../../charts/import",()=>({prepareChartImport:mocks.prepare}));
vi.mock("../reference-planning",()=>({planReferenceDashboard:mocks.plan}));
vi.mock("../create-from-analysis",()=>({resolveDashboardDatasets:vi.fn()}));
vi.mock("../metric-client",()=>({DashboardMetricClient:class{constructor(domainId:string,credentials:unknown){mocks.metricClient(domainId,credentials);}describe=mocks.describe;}}));
import {queryMetricCard} from "../metric-data";
import {addDashboardChartFile,replaceDashboardLayout} from "../mutations";
import {HttpError} from "../../../utils/errors";
import type {DashboardMetricClient} from "../metric-client";
const owner={domainId:"domain",userId:"reader"};
const query={kind:"metric" as const,metricId:"metric",parameters:{year:2026}};
const file={name:"chart.chart.json",content:{dataset:[{id:"metric" as const,dimensions:["name","value"],source:[]}],series:[{id:"main",type:"bar",datasetId:"metric" as const,encode:{x:"name",y:"value"}}],ontomato:{}}};
const source={sessionId:"s",runId:"r",artifactId:"a"};
function board(){return {id:"board",ownerId:"reader",name:"Board",groups:[{id:"group",title:"Group",charts:[{id:"card",name:"Chart",query,chartFile:file}],metrics:[]}]};}
beforeEach(()=>{
  vi.resetAllMocks();mocks.describe.mockResolvedValue({status:"PENDING_REVIEW",parameterDefs:[{name:"year"}],outputColumns:[{key:"name"},{key:"value"}]});mocks.get.mockResolvedValue(board());mocks.owned.mockResolvedValue(board());
  mocks.prepare.mockResolvedValue({file,query,metric:{name:"Metric",status:"PENDING_REVIEW",revision:"revision"},source});
});
it("returns one file beside current rows and passes truncation through",async()=>{
  const truncation={truncated:true as const,rowLimit:1,truncationHint:"Partial"};
  const api={describe:vi.fn().mockResolvedValue({id:"metric",name:"Metric",status:"PENDING_REVIEW",revision:"r"}),execute:vi.fn().mockResolvedValue({columns:[{key:"name"},{key:"value"}],rows:[{name:"Current",value:0}],truncation})};
  const result=await queryMetricCard(owner,{dashboardId:"board",cardId:"card"},api as unknown as DashboardMetricClient);
  expect(result).toMatchObject({file,rows:[{name:"Current",value:0}],truncation});
  expect(result.card).not.toHaveProperty("chartFile");
  expect(api.execute).toHaveBeenCalledWith(query,"r");
});
it("rejects a numeric card whose metric becomes multi-row",async()=>{
  mocks.owned.mockResolvedValue({groups:[{charts:[],metrics:[{id:"number",name:"Number",query,valueField:"value"}]}]});
  const api={describe:vi.fn().mockResolvedValue({revision:"r"}),execute:vi.fn().mockResolvedValue({columns:[{key:"value"}],rows:[{value:1},{value:2}],truncation:null})};
  await expect(queryMetricCard(owner,{dashboardId:"board",cardId:"number"},api as unknown as DashboardMetricClient)).rejects.toMatchObject({code:"CARD_OUTPUT_MISMATCH"});
});
it("returns columns, rows, and truncation for a table card regardless of row count",async()=>{
  const truncation={truncated:true as const,rowLimit:500,truncationHint:"Showing first 500 rows"};
  mocks.owned.mockResolvedValue({groups:[{id:"group",title:"Group",charts:[],metrics:[],tables:[{id:"tbl",name:"Staff",query}]}]});
  const api={
    describe:vi.fn().mockResolvedValue({id:"metric",name:"Metric",status:"PENDING_REVIEW",revision:"r"}),
    execute:vi.fn().mockResolvedValue({columns:[{key:"name",label:"Name"},{key:"count",label:"Count"}],rows:[{name:"CS",count:12}],truncation}),
  };
  const result=await queryMetricCard(owner,{dashboardId:"board",cardId:"tbl"},api as unknown as DashboardMetricClient);
  expect(result).toMatchObject({
    columns:[{key:"name",label:"Name"},{key:"count",label:"Count"}],
    rows:[{name:"CS",count:12}],
    truncation,
    card:{id:"tbl",name:"Staff",query},
    metric:{id:"metric",name:"Metric",revision:"r",status:"PENDING_REVIEW"},
  });
  expect(result).not.toHaveProperty("file");
});
it("checks the target before importing and appends only the prepared drawing",async()=>{
  mocks.get.mockResolvedValueOnce(null);
  await expect(addDashboardChartFile("reader","domain",{source,target:{dashboardId:"missing",groupId:"group"}},{})).rejects.toMatchObject({status:404});
  expect(mocks.prepare).not.toHaveBeenCalled();
  await addDashboardChartFile("reader","domain",{source,target:{dashboardId:"board",groupId:"group"}},{});
  expect(mocks.save.mock.calls[0][2].groups[0].charts[1]).toMatchObject({name:"chart",chartFile:file,query,layout:{colSpan:12,rowSpan:1},source});
  expect(mocks.plan).not.toHaveBeenCalled();
});
it.each([
  [{title:"各教学科研学院在职教职工人数"},"各教学科研学院在职教职工人数"],
  [{},"chart"],
])("names imported cards from the supplied caption or file name (%j)",async(input,name)=>{
  await addDashboardChartFile("reader","domain",{source,target:{dashboardId:"board",groupId:"group"},...input},{});
  expect(mocks.save.mock.calls[0][2].groups[0].charts[1].name).toBe(name);
});
it("does not create a dashboard when file preparation is rejected",async()=>{
  mocks.prepare.mockRejectedValue(new HttpError(422,"Missing source","METRIC_REFERENCE_REQUIRED"));
  await expect(addDashboardChartFile("reader","domain",{source,target:{name:"New"}},{})).rejects.toMatchObject({code:"METRIC_REFERENCE_REQUIRED"});
  expect(mocks.create).not.toHaveBeenCalled();
});
it("creates a personal dashboard from an executable candidate chart",async()=>{
  mocks.create.mockImplementation(async(input)=>({...input,id:"new-board"}));
  await expect(addDashboardChartFile("reader","domain",{source,target:{name:"New"}},{token:"reader"})).resolves.toMatchObject({id:"new-board"});
  expect(mocks.create.mock.calls[0][0].groups[0].charts[0]).toMatchObject({query,chartFile:file,layout:{colSpan:12,rowSpan:1}});
});
it.each(["unavailable","parameter"])("does not store a new chart dashboard when %s admission fails",async(reason)=>{
  if(reason==="unavailable")mocks.describe.mockRejectedValue(new HttpError(404,"Not executable","METRIC_UNAVAILABLE"));
  else mocks.describe.mockResolvedValue({status:"PENDING_REVIEW",parameterDefs:[]});
  await expect(addDashboardChartFile("reader","domain",{source,target:{name:"New"}},{})).rejects.toMatchObject({code:reason==="unavailable"?"METRIC_UNAVAILABLE":"INVALID_PRODUCT_PARAMETER"});
  expect(mocks.create).not.toHaveBeenCalled();expect(mocks.save).not.toHaveBeenCalled();
});
it("keeps the saved query when layout edits replace only the drawing",async()=>{
  await replaceDashboardLayout("reader","domain",{id:"board",groups:[{id:"group",title:"Group",charts:[{id:"card",name:"Renamed",chartFile:structuredClone(file)}],metrics:[]}]},{});
  expect(mocks.save.mock.calls[0][2].groups[0].charts[0]).toMatchObject({name:"Renamed",query,chartFile:file});
  expect(mocks.describe).not.toHaveBeenCalled();
  await expect(replaceDashboardLayout("reader","domain",{id:"board",groups:[{id:"group",title:"Group",charts:[{id:"card",query:{...query,metricId:"other"}}],metrics:[]}]},{})).rejects.toMatchObject({code:"INVALID_REQUEST"});
});

it("describes only changed chart files using the current caller's credentials",async()=>{
  const saved=board();saved.groups[0].charts.push({...saved.groups[0].charts[0],id:"other",query:{...query,metricId:"other-metric"}});
  mocks.get.mockResolvedValue(saved);
  const changed=structuredClone(file);changed.content.series[0].type="line";
  const credentials={token:"caller",apiKey:"caller-key",locale:"en"};
  await replaceDashboardLayout("reader","domain",{id:"board",groups:[{id:"group",title:"Group",charts:[{id:"card",chartFile:changed},{id:"other",chartFile:structuredClone(file)}],metrics:[]}]},credentials);
  expect(mocks.metricClient).toHaveBeenCalledWith("domain",credentials);
  expect(mocks.describe.mock.calls.map(([id])=>id)).toEqual(["metric"]);
  expect(mocks.save.mock.calls[0][2].groups[0].charts[0]).toMatchObject({query,chartFile:changed});
});
it("rejects changed files with missing columns before saving any layout changes",async()=>{
  const changed=structuredClone(file);changed.content.dataset[0].dimensions.push("missing");changed.content.series[0].encode.y="missing";
  await expect(replaceDashboardLayout("reader","domain",{id:"board",groups:[{id:"group",title:"Changed",charts:[{id:"card",chartFile:changed}],metrics:[]}]},{})).rejects.toMatchObject({status:422,code:"CARD_OUTPUT_MISMATCH",details:{cardId:"card",metricId:"metric",missingColumns:["missing"]}});
  expect(mocks.save).not.toHaveBeenCalled();
});
