import {
  APPLICATION_ASSETS_API_PATH,
  applicationAssetManifestResponseSchema,
  rewritePanelAssetReferences,
  scanPanelContentAssetReferences,
  type ApplicationAssetManifest,
} from "@ontomato/contracts/application-assets";
import { nodeApiRequest } from "@ontomato/workbench-ui";

export type PanelAssetLocator =
  | {
      kind: "registered";
      applicationId: string;
      useId: string;
      manifest?: ApplicationAssetManifest;
    }
  | {
      kind: "app-candidate";
      appId: string;
      ref: string;
    }
  | {
      kind: "candidate";
      workspaceId: string;
      ref: string;
    };

export interface PreparedPanelAssets {
  html: string;
  style?: string;
  dispose(): void;
}

function encodeAssetPathSegments(assetPath: string): string {
  return assetPath.split("/").map(segment => encodeURIComponent(segment)).join("/");
}

export async function fetchRegisteredAssetManifest(applicationId: string, useId: string): Promise<ApplicationAssetManifest> {
  const url = `${APPLICATION_ASSETS_API_PATH}/${encodeURIComponent(applicationId)}?${new URLSearchParams({ use: useId })}`;
  const response = await nodeApiRequest(url, { headers: { "Cache-Control": "no-store" } });
  const parsed = applicationAssetManifestResponseSchema.parse(await response.json());
  return parsed.assets;
}

function assetByteUrl(locator: PanelAssetLocator, assetPath: string, manifest?: ApplicationAssetManifest): string {
  const encodedPath = encodeAssetPathSegments(assetPath);
  if (locator.kind === "registered") {
    const entry = manifest?.[assetPath];
    if (!entry) {
      throw new Error(`Application '${locator.applicationId}' does not provide asset '${assetPath}'`);
    }
    return `${APPLICATION_ASSETS_API_PATH}/${encodeURIComponent(locator.applicationId)}/${encodeURIComponent(entry.digest)}/${encodedPath}?${new URLSearchParams({ use: locator.useId })}`;
  }
  if (locator.kind === "app-candidate") {
    return `${APPLICATION_ASSETS_API_PATH}/preview/app/${encodeURIComponent(locator.appId)}/${encodedPath}?${new URLSearchParams({ ref: locator.ref })}`;
  }
  return `${APPLICATION_ASSETS_API_PATH}/preview/workspace/${encodeURIComponent(locator.workspaceId)}/${encodedPath}?${new URLSearchParams({ ref: locator.ref })}`;
}

/**
 * Scans a panel's HTML and optional CSS for static `app-asset:assets/<path>` literals, fetches each unique
 * asset through the authenticated platform API with `no-store`, creates in-memory `blob:` URLs, and returns
 * rewritten HTML/CSS plus a `dispose()` callback that revokes every created `blob:` URL on panel unmount.
 */
export async function resolvePanelAssets(
  content: { html: string; style?: string },
  locator: PanelAssetLocator,
): Promise<PreparedPanelAssets> {
  const scanned = scanPanelContentAssetReferences(content);
  if (scanned.all.length === 0) {
    return {
      html: content.html,
      ...(content.style !== undefined && { style: content.style }),
      dispose() {},
    };
  }

  const uniquePaths = new Set<string>();
  for (const ref of scanned.all) {
    if (!ref.valid) {
      throw new Error(`${ref.file}:${ref.line}:${ref.column}: invalid asset reference '${ref.raw}': ${ref.reason}`);
    }
    uniquePaths.add(ref.assetPath);
  }

  const manifest = locator.kind === "registered"
    ? (locator.manifest ?? await fetchRegisteredAssetManifest(locator.applicationId, locator.useId))
    : undefined;

  const blobUrls = new Map<string, string>();
  const revokeAll = () => {
    for (const url of blobUrls.values()) {
      URL.revokeObjectURL(url);
    }
    blobUrls.clear();
  };

  try {
    await Promise.all([...uniquePaths].map(async assetPath => {
      const url = assetByteUrl(locator, assetPath, manifest);
      const response = await nodeApiRequest(url, { headers: { "Cache-Control": "no-store" } });
      const blob = await response.blob();
      blobUrls.set(assetPath, URL.createObjectURL(blob));
    }));
  } catch (error) {
    revokeAll();
    throw error;
  }

  const lookupUrl = (assetPath: string) => {
    const resolved = blobUrls.get(assetPath);
    if (!resolved) throw new Error(`Missing resolved blob URL for '${assetPath}'`);
    return resolved;
  };

  return {
    html: rewritePanelAssetReferences(content.html, scanned.htmlReferences, lookupUrl),
    ...(content.style !== undefined && {
      style: rewritePanelAssetReferences(content.style, scanned.styleReferences, lookupUrl),
    }),
    dispose: revokeAll,
  };
}
