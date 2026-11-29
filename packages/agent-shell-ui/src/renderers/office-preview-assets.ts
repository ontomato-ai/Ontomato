const APPS_SDK_RELEASE_MARKER = "/apps-sdk/current/";

/**
 * Resolves the one local asset root. In an apps-sdk frame the module URL carries the release's stable public path,
 * including any deployment prefix; elsewhere the product document base is the built product's base.
 */
export function resolveOfficePreviewAssetRoot(moduleUrl: string, documentBase: string): string {
  const markerAt = moduleUrl.indexOf(APPS_SDK_RELEASE_MARKER);
  if (markerAt >= 0) return `${moduleUrl.slice(0, markerAt + APPS_SDK_RELEASE_MARKER.length)}office-preview/`;
  return new URL("office-preview/", documentBase).href;
}

export function officePreviewAssetRoot(): string {
  return resolveOfficePreviewAssetRoot(import.meta.url, document.baseURI);
}

export function officePreviewAssetUrl(path: string): string {
  return new URL(path, officePreviewAssetRoot()).href;
}
