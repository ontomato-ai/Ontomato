import { z } from "zod";
import {
  isApplicationAssetSourcePath,
  validateApplicationAssetBytes,
  validateApplicationAssetPath,
  type ApplicationAssetManifest,
  type ApplicationAssetMime,
} from "@ontomato/contracts/application-assets";
import { candidatePanelSourceSchema, type CandidatePanelSource, type DirectPanelMemberPath } from "@ontomato/contracts/panel-host";
import { panelManifestSchema } from "@ontomato/contracts/panel-manifest";
import { panelDefinitionContentSchema, productPanelContentSchema } from "@ontomato/contracts/product-panels";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import { assertAppBuilderAccess } from "../app-builder/access";
import { sha256Hex } from "../application-assets/validate";
import type { AssistantOwner } from "../assistant/store";
import { readCurrentPanelRecord, readCurrentProjectionRecord } from "../product-panels/current";
import { readPanelDomainComponents } from "../product-panels/component-catalogue";
import { resolvePanelMemberPath } from "../product-panels/member-path";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";

const descriptorSchema = z.object({
  manifest: panelManifestSchema,
  content: productPanelContentSchema.pick({ messages: true }).optional(),
}).strict();
const treeSchema = z.object({ files: z.array(z.object({ path: z.string() })) });

export async function loadWorkspacePanel(
  owner: AssistantOwner, credentials: AssistantCredentials, { id, ref }: CandidatePanelSource["workspace"],
) {
  await assertAppBuilderAccess(credentials);
  const workspace = `/v1/workspaces/${id}`;
  const revision: Record<string, string> = ref === "working" ? {} : { commit: ref };
  // Runtime checks the author and, for a commit, membership in the workspace history.
  const runtime = new RuntimeClient(owner.domainId, undefined, owner.userId);
  const tree = treeSchema.parse(await runtime.request(`${workspace}/tree?${new URLSearchParams(revision)}`));
  const read = async (path: string) =>
    (await runtime.bytes(`${workspace}/files/content?${new URLSearchParams({ ...revision, path })}`)).toString("utf8");
  const readOptional = (path: string) => tree.files.some(file => file.path === path) ? read(path) : undefined;
  const [html, module, descriptorText, recipes] = await Promise.all([
    read("panel.html"), readOptional("panel.mjs"), read("panel.json"), readOptional("recipes.md"),
  ]);
  let descriptor: unknown;
  try {
    descriptor = JSON.parse(descriptorText);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new HttpError(400, `Invalid panel.json: ${error.message}`, "PANEL_CANDIDATE_INVALID");
  }
  const { manifest, content } = descriptorSchema.parse(descriptor);
  const panel = panelDefinitionContentSchema.parse({ manifest, content: { html, module, recipes, ...content } });
  const assetFiles = tree.files.filter(file => isApplicationAssetSourcePath(file.path));
  const applicationAssets: ApplicationAssetManifest = {};
  for (const asset of assetFiles) {
    const bytes = await runtime.bytes(`${workspace}/files/content?${new URLSearchParams({ ...revision, path: asset.path })}`);
    const checked = validateApplicationAssetBytes(asset.path, bytes);
    if (!checked.ok) throw new HttpError(400, checked.message, checked.code, { path: asset.path });
    applicationAssets[checked.path] = { digest: sha256Hex(bytes), mime: checked.mime, size: checked.size };
  }
  return { panel, applicationAssets };
}

export async function readPanelCandidate(
  owner: AssistantOwner, credentials: AssistantCredentials, workspace: CandidatePanelSource["workspace"],
): Promise<CandidatePanelSource> {
  const { panel, applicationAssets } = await loadWorkspacePanel(owner, credentials, workspace);
  const projectionIds = new Set<string>();
  const panelIds = new Set<string>();
  for (const { target } of Object.values(panel.manifest.members)) {
    if ("projectionId" in target) projectionIds.add(target.projectionId);
    if ("panelId" in target) panelIds.add(target.panelId);
  }
  await Promise.all([
    ...[...projectionIds].map(id => readCurrentProjectionRecord(owner, credentials, id)),
    ...[...panelIds].map(id => readCurrentPanelRecord(owner, credentials, id)),
  ]);
  const domainComponents = await readPanelDomainComponents({ domainId: owner.domainId, credentials }, panel.manifest.components);
  return {
    kind: "candidate",
    workspace,
    panel,
    ...(domainComponents && { domainComponents }),
    ...(Object.keys(applicationAssets).length > 0 && { applicationAssets }),
    previewContext: { kind: "preview" },
  };
}

/** Reads validated binary bytes for a workspace candidate's `assets/<path>` file under author workspace authorization. */
export async function readWorkspaceCandidateAsset(
  owner: AssistantOwner,
  credentials: AssistantCredentials,
  workspace: CandidatePanelSource["workspace"],
  assetPath: string,
): Promise<{ bytes: Buffer; mime: ApplicationAssetMime; size: number }> {
  await assertAppBuilderAccess(credentials);
  const checkedPath = validateApplicationAssetPath(assetPath);
  if (!checkedPath.ok) throw new HttpError(400, checkedPath.message, checkedPath.code, { path: assetPath });
  const revision: Record<string, string> = workspace.ref === "working" ? {} : { commit: workspace.ref };
  const runtime = new RuntimeClient(owner.domainId, undefined, owner.userId);
  const bytes = await runtime.bytes(`/v1/workspaces/${workspace.id}/files/content?${new URLSearchParams({ ...revision, path: checkedPath.path })}`);
  const checked = validateApplicationAssetBytes(checkedPath.path, bytes);
  if (!checked.ok) throw new HttpError(400, checked.message, checked.code, { path: checkedPath.path });
  return { bytes, mime: checked.mime, size: checked.size };
}

export async function resolvePanelCandidateMember(
  owner: AssistantOwner, credentials: AssistantCredentials, workspace: CandidatePanelSource["workspace"],
  memberPath: DirectPanelMemberPath,
) {
  const { panel } = await loadWorkspacePanel(owner, credentials, workspace);
  const placement = await resolvePanelMemberPath(owner, credentials, panel, memberPath);
  if (placement.kind !== "projection")
    throw new HttpError(403, "The member path does not select a projection", "PANEL_MEMBER_FORBIDDEN");
  const previewContext: CandidatePanelSource["previewContext"] = { kind: "preview" };
  return { ...placement, previewContext };
}

export const panelCandidateQuerySchema = candidatePanelSourceSchema.shape.workspace.pick({ ref: true });
