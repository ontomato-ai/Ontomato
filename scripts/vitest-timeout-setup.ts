import { vi } from "vitest";
import { VITEST_WAIT_FOR_TIMEOUT_MS } from "./vitest-defaults";

const wrappedWaitFor = Symbol.for("ontomato.vitest.waitForDefaultTimeout");
const currentWaitFor = vi.waitFor as typeof vi.waitFor & { [wrappedWaitFor]?: true };

if (!currentWaitFor[wrappedWaitFor]) {
  const originalWaitFor = vi.waitFor.bind(vi);
  const waitForWithDefaultTimeout: typeof vi.waitFor = (callback, options) => {
    if (typeof options === "number") return originalWaitFor(callback, options);
    return originalWaitFor(
      callback,
      options?.timeout === undefined
        ? { ...options, timeout: VITEST_WAIT_FOR_TIMEOUT_MS }
        : options,
    );
  };
  Object.defineProperty(waitForWithDefaultTimeout, wrappedWaitFor, { value: true });
  vi.waitFor = waitForWithDefaultTimeout;
}
