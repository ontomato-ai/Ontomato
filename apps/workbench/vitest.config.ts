import { defineConfig } from "vitest/config";
import { vitestTimeouts } from "../../scripts/vitest-defaults";

export default defineConfig({
  test: {
    ...vitestTimeouts(),
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
  },
});
