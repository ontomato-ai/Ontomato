import { defineConfig } from "vitest/config";
import { vitestTimeouts } from "../../scripts/vitest-defaults";

export default defineConfig({
  test: {
    ...vitestTimeouts(),
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
    // A synthetic model runtime service credential; no real credential is read.
    env: { ONTOMATO_MODEL_RUNTIME_TOKEN: "synthetic-runtime-token" },
    // A TZ change only reaches the real time zone in a child process; worker threads keep the zone
    // their isolate started with. Time-zone tests need the real process zone.
    poolMatchGlobs: [["**/__tests__/*time-zone*.test.ts", "forks"]],
  },
});
