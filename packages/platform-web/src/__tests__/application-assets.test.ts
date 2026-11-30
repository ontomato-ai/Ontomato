import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installAuthHost } from "@ontomato/workbench-ui/utils/auth";
import { installWorkbenchI18n } from "@ontomato/workbench-ui/i18n";
import publicEn from "@ontomato/workbench-ui/locales/en";
import en from "element-plus/es/locale/lang/en";
import { resolvePanelAssets } from "../application-assets";

installAuthHost({
  getToken: () => "session-token",
  getApiKey: () => null,
  responseStatusError: () => null,
  getUserInfo: () => null,
  verifySessionOnce: () => Promise.resolve("valid"),
  handleAuthExpired: () => {},
});

installWorkbenchI18n({
  supported: ["en"],
  defaultLocale: "en",
  initialLocale: "en",
  switchEnabled: false,
  save: null,
  messages: { en: publicEn },
  elementLocale: () => en,
});

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

describe("resolvePanelAssets", () => {
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  let blobCounter = 0;

  beforeEach(() => {
    createdUrls.length = 0;
    revokedUrls.length = 0;
    blobCounter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:https://host/asset-${++blobCounter}`;
      createdUrls.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("performs zero requests when panel content has no app-asset references", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const prepared = await resolvePanelAssets(
      { html: `<div id="app"><img src="/static/logo.png" /></div>` },
      { kind: "registered", applicationId: "app-a", useId: "main" },
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prepared.html).toBe(`<div id="app"><img src="/static/logo.png" /></div>`);
    prepared.dispose();
  });

  it("fetches formal assets with authenticated no-store requests, rewrites HTML and CSS, and revokes on dispose", async () => {
    const requests: Array<{ url: string; cacheControl: string | null; tk: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({ url, cacheControl: headers.get("cache-control"), tk: headers.get("tk") });
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }));

    const prepared = await resolvePanelAssets(
      {
        html: `<div id="app"><img src="app-asset:assets/hero.png" /></div><style>.a { background: url("app-asset:assets/hero.png"); }</style>`,
        style: `.b { background-image: url('app-asset:assets/nested/bg.webp'); }`,
      },
      {
        kind: "registered",
        applicationId: "app-a",
        useId: "main",
        manifest: {
          "assets/hero.png": { digest: DIGEST_A, mime: "image/png", size: 4 },
          "assets/nested/bg.webp": { digest: DIGEST_B, mime: "image/webp", size: 4 },
        },
      },
    );

    expect(requests.map(r => r.url).sort()).toEqual([
      `/api/application-assets/app-a/${DIGEST_A}/assets/hero.png?use=main`,
      `/api/application-assets/app-a/${DIGEST_B}/assets/nested/bg.webp?use=main`,
    ]);
    for (const req of requests) {
      expect(req.cacheControl).toBe("no-store");
      expect(req.tk).toBe("session-token");
    }
    expect(prepared.html).not.toContain("app-asset:");
    expect(prepared.style).not.toContain("app-asset:");
    expect(createdUrls).toHaveLength(2);

    prepared.dispose();
    expect(revokedUrls.sort()).toEqual([...createdUrls].sort());
  });

  it("loads formal manifest on demand when not bundled and supports app-candidate and candidate previews", async () => {
    const seenUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === "/api/application-assets/app-a?use=main") {
        return Response.json({
          applicationId: "app-a",
          assets: { "assets/hero.png": { digest: DIGEST_A, mime: "image/png", size: 4 } },
        });
      }
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
    }));

    const reg = await resolvePanelAssets(
      { html: `<img src="app-asset:assets/hero.png" />` },
      { kind: "registered", applicationId: "app-a", useId: "main" },
    );
    const appPrev = await resolvePanelAssets(
      { html: `<img src="app-asset:assets/hero.png" />` },
      { kind: "app-candidate", appId: "app-a", ref: "working" },
    );
    const wsPrev = await resolvePanelAssets(
      { html: `<img src="app-asset:assets/hero.png" />` },
      { kind: "candidate", workspaceId: "11111111-1111-4111-8111-111111111111", ref: "working" },
    );

    expect(seenUrls).toEqual([
      "/api/application-assets/app-a?use=main",
      `/api/application-assets/app-a/${DIGEST_A}/assets/hero.png?use=main`,
      "/api/application-assets/preview/app/app-a/assets/hero.png?ref=working",
      "/api/application-assets/preview/workspace/11111111-1111-4111-8111-111111111111/assets/hero.png?ref=working",
    ]);

    reg.dispose();
    appPrev.dispose();
    wsPrev.dispose();
    expect(revokedUrls).toHaveLength(3);
  });

  it("revokes already-created blob URLs when another asset fetch fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      if (String(input).includes("good.png")) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
      }
      return Response.json({ error: { message: "Forbidden" } }, { status: 403 });
    }));

    await expect(resolvePanelAssets(
      { html: `<img src="app-asset:assets/good.png" /><img src="app-asset:assets/bad.png" />` },
      { kind: "app-candidate", appId: "app-a", ref: "working" },
    )).rejects.toThrow();

    expect(createdUrls).toHaveLength(1);
    expect(revokedUrls).toEqual(createdUrls);
  });
});
