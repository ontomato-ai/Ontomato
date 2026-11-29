import { defineConfig } from "vitest/config";
import parityConfig from "./vitest.parity.config";

export default defineConfig(async env => {
  const config = await (typeof parityConfig === "function" ? parityConfig(env) : parityConfig);
  return {
    ...config,
    test: {
      ...config.test,
      include: [
        "src/__tests__/fixtures/agent-session-parity/task-process-parity.parity.ts",
        "src/__tests__/fixtures/agent-session-parity/task-process-binding.parity.ts",
      ],
    },
  };
});
