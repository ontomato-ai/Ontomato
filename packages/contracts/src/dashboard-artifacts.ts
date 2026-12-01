import { z } from "zod";
export const dashboardCreateFromDatasetSchema = z.object({
  sessionId: z.string().uuid(),
  datasetArtifactId: z.string().uuid(),
  name: z.string().trim().min(1).optional(),
}).strict();
export const dashboardAddDatasetSchema = z
  .object({
    sessionId: z.string().uuid(),
    datasetArtifactId: z.string().uuid(),
    dashboardId: z.string().min(1),
    groupId: z.string().min(1),
    name: z.string().trim().min(1).optional(),
  })
  .strict();
export type DashboardCreateFromDataset = z.infer<typeof dashboardCreateFromDatasetSchema>;
export type DashboardAddDataset = z.infer<typeof dashboardAddDatasetSchema>;

export const dashboardChartFileSourceSchema = z.object({sessionId:z.string().uuid(),runId:z.string().uuid(),artifactId:z.string().uuid()}).strict();
export const dashboardAddChartFileSchema = z.object({
  source: dashboardChartFileSourceSchema,
  title: z.string().trim().min(1).optional(),
  target: z.union([
    z.object({dashboardId:z.string().min(1),groupId:z.string().min(1)}).strict(),
    z.object({name:z.string().min(1)}).strict(),
  ]),
}).strict();
export type DashboardAddChartFile = z.infer<typeof dashboardAddChartFileSchema>;
