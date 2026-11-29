/**
 * Continuous member reads invoke component callbacks outside Vue's render lifecycle. Every such invocation passes
 * through this one boundary: synchronous consumption errors are returned to the transport so it can end only that
 * member without moving its position; end-notification errors are reported through the host's existing component
 * error path after the member has already been unregistered.
 */
export function invokePanelLiveCallback<T>(
  callback: () => T, reportError?: (reason: unknown) => void,
): { ok: true; value: T } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: callback() };
  } catch (error) {
    reportError?.(error);
    return { ok: false, error };
  }
}
