import { defineConfig } from "vitest/config";
import { vitestTimeouts } from "../../scripts/vitest-defaults";

export default defineConfig({
  test: {
    ...vitestTimeouts(),
    environment: "happy-dom",
    include: ["src/**/__tests__/**/*.test.ts"],
  },
});
