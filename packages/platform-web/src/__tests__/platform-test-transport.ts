import { vi } from "vitest";
import { createApp, ref } from "vue";
import type { Router } from "vue-router";
import elementEn from "element-plus/es/locale/lang/en";
import { EXECUTION_CONTEXT_HEADER } from "@ontomato/contracts/execution-context";
import type { PlatformPreferences } from "@ontomato/platform-admin";
import { installAuthHost } from "@ontomato/workbench-ui/utils/auth";
import { installWorkbenchI18n } from "@ontomato/workbench-ui/i18n";
import publicEn from "@ontomato/workbench-ui/locales/en";
import { installAppHost, installProductEmbedding } from "../app-host";

export interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  credential: string | null;
  /** The execution context the request is marked with (`X-Ontomato-Execution-Context`), or null for a live request. */
  execution: string | null;
  body: unknown;
}

/** Installs real platform services with the reader and HTTP responses provided by the test. */
export function installTestTransport(
  router: Router, token: string, answer: (request: RecordedRequest) => Response | Promise<Response>,
) {
  const sent: RecordedRequest[] = [];
  installAuthHost({
    getToken: () => token,
    getApiKey: () => null,
    getUserInfo: () => null,
    responseStatusError: () => null,
    verifySessionOnce: async () => "valid",
    handleAuthExpired: () => {},
  });
  installWorkbenchI18n({
    supported: ["en"],
    defaultLocale: "en",
    initialLocale: "en",
    switchEnabled: false,
    save: null,
    messages: { en: publicEn },
    elementLocale: () => elementEn,
  });
  installAppHost({
    credential: { type: "token", token: token },
    preferences: { locale: ref("en"), theme: ref("light") } as PlatformPreferences,
    router,
    onAuthFailure: vi.fn(),
  });
  installProductEmbedding(createApp({}));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.href);
    const request: RecordedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      search: url.search,
      credential: new Headers(init?.headers).get("tk"),
      execution: new Headers(init?.headers).get(EXECUTION_CONTEXT_HEADER),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body instanceof FormData ? init.body : null),
    };
    sent.push(request);
    return answer(request);
  });
  return sent;
}
