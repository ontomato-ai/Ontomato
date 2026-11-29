import { defineConfig } from "vitest/config";
import { vitestTimeouts } from "../../scripts/vitest-defaults";

export default defineConfig({
  test: {
    ...vitestTimeouts(),
  },
});
