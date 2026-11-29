import { defineConfig } from "vitest/config";
import webConfig from "../../../../vitest.config";

export default defineConfig(async env => {
  const config = await (typeof webConfig === "function" ? webConfig(env) : webConfig);
  return {
    ...config,
    test: {
      ...config.test,
      environment: "happy-dom",
      include: ["src/__tests__/fixtures/agent-session-parity/agent-session-read-parity.parity.ts"],
    },
  };
});
