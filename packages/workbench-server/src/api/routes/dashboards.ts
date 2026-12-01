import { Router, type Router as ExpressRouter } from "express";

import { getOwnedDashboard, listDashboardGroups, parseDashboardInput } from "../../services/dashboard/access";
import { createDashboardFromDataset } from "../../services/dashboard/create-from-analysis";
import {
  addDashboardChartFile,
  addDashboardDataset,
  createDashboardDimension,
  createEmptyDashboard,
  deleteDashboardById,
  deleteDashboardChart,
  deleteDashboardDimension,
  deleteDashboardMetric,
  renameDashboard,
  renameDashboardChart,
  renameDashboardDimension,
  renameDashboardMetric,
  replaceDashboardLayout,
} from "../../services/dashboard/mutations";
import { listDashboards } from "../../services/dashboard/store";
import { requireDomainId, credentialsFromRequest, type AuthenticatedRequest } from "../../utils/request-identity";
import { asyncHandler } from "../utils/http";
import { dashboardCardRequestSchema, dashboardAuthoring } from "@ontomato/contracts/dashboard";
import { dashboardCreateFromDatasetSchema, dashboardAddDatasetSchema, dashboardAddChartFileSchema } from "@ontomato/contracts/dashboard-artifacts";
import { DashboardMetricClient } from "../../services/dashboard/metric-client";
import { queryMetricCard, metricCardParameterForm, saveMetricCardParameters } from "../../services/dashboard/metric-data";
const router: ExpressRouter = Router();
function metricContext(req: AuthenticatedRequest) {
  const domainId = requireDomainId(req);
  return {
    owner: { userId: req.userId, domainId },
    client: new DashboardMetricClient(domainId, credentialsFromRequest(req)),
  };
}
router.post("/query-card", asyncHandler(async (req, res) => {
  const { owner, client } = metricContext(req as AuthenticatedRequest);
  res.json({ success: true, data: await queryMetricCard(owner, parseDashboardInput(dashboardCardRequestSchema, req.body), client) });
}));
router.post("/card-parameter-form", asyncHandler(async (req, res) => {
  const { owner, client } = metricContext(req as AuthenticatedRequest);
  res.json({ success: true, data: await metricCardParameterForm(owner, parseDashboardInput(dashboardCardRequestSchema, req.body), client) });
}));
router.post(dashboardAuthoring["dashboard.card.parameters"].path, asyncHandler(async (req, res) => {
  const { owner, client } = metricContext(req as AuthenticatedRequest);
  res.json({ success: true, data: await saveMetricCardParameters(owner, parseDashboardInput(dashboardAuthoring["dashboard.card.parameters"].schema, req.body), client) });
}));
router.get(
  "/",
  asyncHandler(async (req, res) => {
    res.json({
      data: await listDashboards(
        (req as AuthenticatedRequest).userId,
        requireDomainId(req as AuthenticatedRequest)
      ),
    });
  })
);
router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const ownerId = (req as AuthenticatedRequest).userId;
    const domainId = requireDomainId(req as AuthenticatedRequest);
    const detail = await getOwnedDashboard(ownerId, domainId, req.params.id);
    res.json({ data: detail });
  })
);
router.post(
  "/create",
  asyncHandler(async (req, res) => {
    const ownerId = (req as AuthenticatedRequest).userId;
    const domainId = requireDomainId(req as AuthenticatedRequest);
    const data = await createEmptyDashboard(ownerId, domainId, req.body || {});
    res.json({ success: true, data });
  })
);
router.post(
  "/createDimension",
  asyncHandler(async (req, res) => {
    await createDashboardDimension(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      req.body || {}
    );
    res.json({ success: true });
  })
);
router.post(
  "/groups",
  asyncHandler(async (req, res) => {
    const data = await listDashboardGroups(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      req.body?.id
    );
    res.json({ success: true, data });
  })
);
router.post(
  "/queryList",
  asyncHandler(async (req, res) => {
    res.json({
      success: true,
      data: await listDashboards(
        (req as AuthenticatedRequest).userId,
        requireDomainId(req as AuthenticatedRequest)
      ),
    });
  })
);
router.post(
  "/create-from-dataset",
  asyncHandler(async (req, res) => {
    const { userId, token, apiKey, locale } = req as AuthenticatedRequest;
    const data = await createDashboardFromDataset(
      userId,
      requireDomainId(req as AuthenticatedRequest),
      parseDashboardInput(dashboardCreateFromDatasetSchema, req.body),
      { token, apiKey, locale }
    );
    res.json({ success: true, data });
  })
);
router.post(
  "/add-dataset",
  asyncHandler(async (req, res) => {
    const { userId, token, apiKey, locale } = req as AuthenticatedRequest;
    const data = await addDashboardDataset(
      userId, requireDomainId(req as AuthenticatedRequest),
      parseDashboardInput(dashboardAddDatasetSchema, req.body), { token, apiKey, locale }
    );
    res.json({ success: true, data });
  })
);
router.post("/add-chart-file",asyncHandler(async(req,res)=>{
  const request=req as AuthenticatedRequest,domainId=requireDomainId(request);
  const body=parseDashboardInput(dashboardAddChartFileSchema,req.body);
  const credentials={token:request.token,apiKey:request.apiKey,locale:request.locale};
  const data=await addDashboardChartFile(request.userId,domainId,body,credentials);
  res.json({success:true,data});
}));
router.post(
  dashboardAuthoring["dashboard.rename"].path,
  asyncHandler(async (req, res) => {
    await renameDashboard(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      parseDashboardInput(dashboardAuthoring["dashboard.rename"].schema, req.body)
    );
    res.json({ success: true });
  })
);
router.post(
  "/delete",
  asyncHandler(async (req, res) => {
    await deleteDashboardById(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      req.body || {}
    );
    res.json({ success: true });
  })
);
router.post(
  dashboardAuthoring["dashboard.group.rename"].path,
  asyncHandler(async (req, res) => {
    await renameDashboardDimension(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      parseDashboardInput(dashboardAuthoring["dashboard.group.rename"].schema, req.body)
    );
    res.json({ success: true });
  })
);
router.post(
  "/deleteDimension",
  asyncHandler(async (req, res) => {
    await deleteDashboardDimension(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      req.body || {}
    );
    res.json({ success: true });
  })
);
router.post(
  dashboardAuthoring["dashboard.chart.rename"].path,
  asyncHandler(async (req, res) => {
    await renameDashboardChart(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      parseDashboardInput(dashboardAuthoring["dashboard.chart.rename"].schema, req.body)
    );
    res.json({ success: true });
  })
);
router.post(
  "/deleteResultSet",
  asyncHandler(async (req, res) => {
    await deleteDashboardChart(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      req.body || {}
    );
    res.json({ success: true });
  })
);
router.post(
  dashboardAuthoring["dashboard.layout"].path,
  asyncHandler(async (req, res) => {
    await replaceDashboardLayout(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      req.body || {},
      credentialsFromRequest(req as AuthenticatedRequest)
    );
    res.json({ success: true });
  })
);
router.post(
  dashboardAuthoring["dashboard.metric.rename"].path,
  asyncHandler(async (req, res) => {
    await renameDashboardMetric(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      parseDashboardInput(dashboardAuthoring["dashboard.metric.rename"].schema, req.body)
    );
    res.json({ success: true });
  })
);
router.post(
  "/deleteMetric",
  asyncHandler(async (req, res) => {
    await deleteDashboardMetric(
      (req as AuthenticatedRequest).userId,
      requireDomainId(req as AuthenticatedRequest),
      req.body || {}
    );
    res.json({ success: true });
  })
);
export default router;
