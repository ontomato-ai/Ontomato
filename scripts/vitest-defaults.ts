import { fileURLToPath } from "node:url";

export const VITEST_TEST_TIMEOUT_MS = 60_000;
export const VITEST_HOOK_TIMEOUT_MS = 60_000;
export const VITEST_WAIT_FOR_TIMEOUT_MS = 10_000;

export function vitestTimeouts(setupFiles: string[] = []) {
  return {
    testTimeout: VITEST_TEST_TIMEOUT_MS,
    hookTimeout: VITEST_HOOK_TIMEOUT_MS,
    setupFiles: [fileURLToPath(new URL("./vitest-timeout-setup.ts", import.meta.url)), ...setupFiles],
  };
}
