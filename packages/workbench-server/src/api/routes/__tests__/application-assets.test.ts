import express from "express";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APPLICATION_ASSETS_API_PATH } from "@ontomato/contracts/application-assets";
import { errorHandler } from "../../middleware/error-handler";
import { installWorkbenchIdentity } from "../../../identity/installed";
import type { WorkbenchIdentity } from "../../../identity/types";
import { HttpError } from "../../../utils/errors";
import { sha256Hex } from "../../../services/application-assets/validate";

const mocks = vi.hoisted(() => ({
  admitEntryViaJava: vi.fn(),
  listManifest: vi.fn(),
  findByDigestAndPath: vi.fn(),
  readApplicationPreviewAsset: vi.fn(),
  readWorkspaceCandidateAsset: vi.fn(),
  authenticated: true,
}));

vi.mock("../../../services/product-panels/java-panel-reads", () => ({
  admitEntryViaJava: mocks.admitEntryViaJava,
}));
vi.mock("../../../services/application-assets/store", () => ({
  applicationAssetsStore: {
    listManifest: mocks.listManifest,
    findByDigestAndPath: mocks.findByDigestAndPath,
  },
}));
vi.mock("../../../services/app-builder/preview-service", () => ({
  readApplicationPreviewAsset: mocks.readApplicationPreviewAsset,
}));
vi.mock("../../../services/workspaces/panel-candidate", () => ({
  readWorkspaceCandidateAsset: mocks.readWorkspaceCandidateAsset,
}));

const { applicationAssetsRouter } = await import("../application-assets");

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
const PNG_DIGEST = sha256Hex(PNG_BYTES);

let server: Server;
let base: string;

beforeAll(async () => {
  installWorkbenchIdentity({
    requireDomainId: () => "domain-a",
  } as unknown as WorkbenchIdentity);
  const app = express();
  app.use((req, res, next) => {
    if (!mocks.authenticated) {
      res.status(401).json({ success: false, error: { code: "UNAUTHORIZED", message: "Authentication required" } });
      return;
    }
    Object.assign(req, { userId: "alice", domainId: "domain-a", token: "tok-1", locale: "en" });
    next();
  });
  app.use(APPLICATION_ASSETS_API_PATH, applicationAssetsRouter);
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticated = true;
});

describe("application-assets routes", () => {
  it("serves formal asset manifest and bytes when Java entry admission allows, with nosniff and no-store", async () => {
    mocks.admitEntryViaJava.mockResolvedValue({
      viewer: { userId: "alice", domainId: "domain-a" },
      status: "ready",
    });
    mocks.listManifest.mockResolvedValue({
      "assets/hero.png": { digest: PNG_DIGEST, mime: "image/png", size: PNG_BYTES.byteLength },
    });
    mocks.findByDigestAndPath.mockResolvedValue({
      path: "assets/hero.png",
      digest: PNG_DIGEST,
      mime: "image/png",
      size: PNG_BYTES.byteLength,
      bytes: PNG_BYTES,
    });

    const manifestRes = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/app-demo?use=main`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("cache-control")).toBe("no-store");
    expect(await manifestRes.json()).toEqual({
      applicationId: "app-demo",
      assets: {
        "assets/hero.png": { digest: PNG_DIGEST, mime: "image/png", size: PNG_BYTES.byteLength },
      },
    });
    expect(mocks.admitEntryViaJava).toHaveBeenCalledWith(
      { applicationId: "app-demo", useId: "main" },
      expect.objectContaining({ token: "tok-1" }),
    );

    const bytesRes = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/app-demo/${PNG_DIGEST}/assets/hero.png?use=main`);
    expect(bytesRes.status).toBe(200);
    expect(bytesRes.headers.get("content-type")).toContain("image/png");
    expect(bytesRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bytesRes.headers.get("cache-control")).toBe("no-store");
    const received = Buffer.from(await bytesRes.arrayBuffer());
    expect(received.equals(PNG_BYTES)).toBe(true);
  });

  it("refuses forbidden, cross-app/missing-use, stale digest, and unauthenticated formal asset requests", async () => {
    mocks.admitEntryViaJava.mockResolvedValueOnce({
      viewer: { userId: "alice", domainId: "domain-a" },
      status: "forbidden",
      code: "ENTRY_FORBIDDEN",
      reason: "Denied",
    });
    const forbidden = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/app-demo/${PNG_DIGEST}/assets/hero.png?use=main`);
    expect(forbidden.status).toBe(403);
    expect(mocks.findByDigestAndPath).not.toHaveBeenCalled();

    mocks.admitEntryViaJava.mockResolvedValueOnce({
      viewer: { userId: "alice", domainId: "domain-a" },
      status: "empty",
      code: "PANEL_ENTRY_NOT_FOUND",
      reason: "Not found",
    });
    const wrongUse = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/app-other/${PNG_DIGEST}/assets/hero.png?use=main`);
    expect(wrongUse.status).toBe(404);

    mocks.admitEntryViaJava.mockResolvedValueOnce({
      viewer: { userId: "alice", domainId: "domain-a" },
      status: "ready",
    });
    mocks.findByDigestAndPath.mockResolvedValueOnce(null);
    const staleDigest = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/app-demo/${"0".repeat(64)}/assets/hero.png?use=main`);
    expect(staleDigest.status).toBe(404);

    mocks.authenticated = false;
    const unauth = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/app-demo/${PNG_DIGEST}/assets/hero.png?use=main`);
    expect(unauth.status).toBe(401);
  });

  it("serves preview asset bytes through builder and workspace candidate authorization only", async () => {
    mocks.readApplicationPreviewAsset.mockResolvedValueOnce({
      bytes: PNG_BYTES,
      mime: "image/png",
      size: PNG_BYTES.byteLength,
    });
    const appPreview = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/preview/app/app-demo/assets/hero.png?ref=working`);
    expect(appPreview.status).toBe(200);
    expect(appPreview.headers.get("x-content-type-options")).toBe("nosniff");
    expect(appPreview.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await appPreview.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
    expect(mocks.admitEntryViaJava).not.toHaveBeenCalled();

    mocks.readApplicationPreviewAsset.mockRejectedValueOnce(new HttpError(403, "Forbidden", "FORBIDDEN"));
    const deniedPreview = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/preview/app/app-demo/assets/hero.png?ref=working`);
    expect(deniedPreview.status).toBe(403);

    const wsId = "11111111-1111-4111-8111-111111111111";
    mocks.readWorkspaceCandidateAsset.mockResolvedValueOnce({
      bytes: PNG_BYTES,
      mime: "image/png",
      size: PNG_BYTES.byteLength,
    });
    const wsPreview = await fetch(`${base}${APPLICATION_ASSETS_API_PATH}/preview/workspace/${wsId}/assets/hero.png?ref=working`);
    expect(wsPreview.status).toBe(200);
    expect(Buffer.from(await wsPreview.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
  });
});
