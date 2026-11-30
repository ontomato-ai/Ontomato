import { Router } from "express";
import { z } from "zod";
import {
  applicationAssetDigestSchema,
  applicationAssetManifestResponseSchema,
  applicationAssetPathSchema,
} from "@ontomato/contracts/application-assets";
import { productCurrentIdParamsSchema } from "@ontomato/contracts/product-record-id";
import { workspaceCommitSchema, workspaceIdSchema } from "@ontomato/contracts/workspaces";
import { HttpError } from "../../utils/errors";
import { context, wrap } from "../utils/agent-host";
import { applicationAssetsStore } from "../../services/application-assets/store";
import { admitEntryViaJava } from "../../services/product-panels/java-panel-reads";
import { readApplicationPreviewAsset } from "../../services/app-builder/preview-service";
import { readWorkspaceCandidateAsset } from "../../services/workspaces/panel-candidate";

const useQuerySchema = z.object({
  use: z.string().min(1).max(200),
}).strict();

const previewRefQuerySchema = z.object({
  ref: z.union([z.literal("working"), workspaceCommitSchema]).default("working"),
}).strict();

const formalAssetParamsSchema = z.object({
  appId: productCurrentIdParamsSchema.shape.id,
  digest: applicationAssetDigestSchema,
  0: applicationAssetPathSchema,
});

const previewAppAssetParamsSchema = z.object({
  appId: productCurrentIdParamsSchema.shape.id,
  0: applicationAssetPathSchema,
});

const previewWorkspaceAssetParamsSchema = z.object({
  workspaceId: workspaceIdSchema,
  0: applicationAssetPathSchema,
});

async function requireAdmittedApplicationEntry(
  applicationId: string,
  useId: string,
  credentials: ReturnType<typeof context>["credentials"],
) {
  const decision = await admitEntryViaJava({ applicationId, useId }, credentials);
  if (decision.status === "ready") return decision.viewer;
  if (decision.status === "forbidden") {
    throw new HttpError(403, decision.reason ?? "Application entry access denied", decision.code ?? "FORBIDDEN");
  }
  if (decision.status === "empty") {
    throw new HttpError(404, decision.reason ?? "Application entry not found", decision.code ?? "NOT_FOUND");
  }
  throw new HttpError(502, decision.reason ?? "Failed to admit application entry", decision.code ?? "PANEL_READ_OWNER_ERROR");
}

function sendAssetBytes(res: Parameters<Parameters<typeof wrap>[0]>[1], asset: { bytes: Buffer; mime: string }) {
  res.set({
    "Content-Type": asset.mime,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  }).send(asset.bytes);
}

export const applicationAssetsRouter = Router();

/** Application Builder preview asset bytes (author authorization only; never opens formal assets). */
applicationAssetsRouter.get("/preview/app/:appId/*", wrap(async (req, res) => {
  const { owner, credentials } = context(req);
  const { appId, 0: assetPath } = previewAppAssetParamsSchema.parse(req.params);
  const { ref } = previewRefQuerySchema.parse(req.query);
  const asset = await readApplicationPreviewAsset(owner, credentials, appId, ref, assetPath);
  sendAssetBytes(res, asset);
}));

/** Workspace single-panel candidate preview asset bytes (author authorization only). */
applicationAssetsRouter.get("/preview/workspace/:workspaceId/*", wrap(async (req, res) => {
  const { owner, credentials } = context(req);
  const { workspaceId, 0: assetPath } = previewWorkspaceAssetParamsSchema.parse(req.params);
  const { ref } = previewRefQuerySchema.parse(req.query);
  const asset = await readWorkspaceCandidateAsset(owner, credentials, { id: workspaceId, ref }, assetPath);
  sendAssetBytes(res, asset);
}));

/** Current published asset manifest for an admitted application entry. */
applicationAssetsRouter.get("/:appId", wrap(async (req, res) => {
  const { credentials } = context(req);
  const appId = productCurrentIdParamsSchema.shape.id.parse(req.params.appId);
  const { use } = useQuerySchema.parse(req.query);
  const viewer = await requireAdmittedApplicationEntry(appId, use, credentials);
  const assets = await applicationAssetsStore.listManifest(viewer.domainId, appId);
  res.set("Cache-Control", "no-store").json(
    applicationAssetManifestResponseSchema.parse({ applicationId: appId, assets }),
  );
}));

/** Current published asset bytes for an admitted application entry, bound to the current manifest digest. */
applicationAssetsRouter.get("/:appId/:digest/*", wrap(async (req, res) => {
  const { credentials } = context(req);
  const { appId, digest, 0: assetPath } = formalAssetParamsSchema.parse(req.params);
  const { use } = useQuerySchema.parse(req.query);
  const viewer = await requireAdmittedApplicationEntry(appId, use, credentials);
  const record = await applicationAssetsStore.findByDigestAndPath(viewer.domainId, appId, digest, assetPath);
  if (!record) throw new HttpError(404, "Application asset not found", "NOT_FOUND");
  sendAssetBytes(res, record);
}));
