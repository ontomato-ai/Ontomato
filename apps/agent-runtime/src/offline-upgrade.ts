import "dotenv/config";
import { RuntimeStore } from "@ontomato/agent-runtime";
import {
  asOfflineUpgradeStore,
  runOfflineRuntimeUpgrade,
  type OfflineUpgradeInput,
} from "@ontomato/agent-runtime/offline-upgrade";
import { databaseUrl } from "./database.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseInput(raw: string): OfflineUpgradeInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // JSON.parse errors can quote credentials; emit only a static message.
    throw new Error("Invalid JSON payload on stdin");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object payload on stdin");
  }
  const payload = parsed as Record<string, unknown>;
  if (payload.domains !== undefined && !Array.isArray(payload.domains)) {
    throw new Error("Expected domains array in payload");
  }
  if (payload.mcpServices !== undefined && !Array.isArray(payload.mcpServices)) {
    throw new Error("Expected mcpServices array in payload");
  }
  return {
    hostId: typeof payload.hostId === "string" ? payload.hostId : undefined,
    domains: (payload.domains ?? []) as OfflineUpgradeInput["domains"],
    mcpServices: (payload.mcpServices ?? []) as OfflineUpgradeInput["mcpServices"],
  };
}

function validateConfiguredHost(hostId: string): void {
  const rawHosts = process.env.AGENT_RUNTIME_HOSTS;
  if (!rawHosts?.trim()) return;
  let hosts: unknown;
  try {
    hosts = JSON.parse(rawHosts);
  } catch {
    throw new Error("Invalid JSON in AGENT_RUNTIME_HOSTS");
  }
  if (!Array.isArray(hosts) || !hosts.some((entry) => entry && typeof entry === "object" && (entry as { id?: unknown }).id === hostId)) {
    throw new Error("Requested hostId is not configured in AGENT_RUNTIME_HOSTS");
  }
}

async function main() {
  const token = process.env.ONTOMATO_MODEL_RUNTIME_TOKEN;
  if (!token?.trim()) {
    throw new Error("ONTOMATO_MODEL_RUNTIME_TOKEN is required");
  }
  const input = parseInput(await readStdin());
  validateConfiguredHost(input.hostId?.trim() || "workbench");

  const store = new RuntimeStore(
    databaseUrl(process.env),
    process.env.AGENT_RUNTIME_SCHEMA || "agent_runtime",
  );
  try {
    const result = await runOfflineRuntimeUpgrade(asOfflineUpgradeStore(store), token, input);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await store.close();
  }
}

main().catch((error) => {
  // Never print raw exception stacks or third-party validation messages that may include input values.
  const safeMessage = error instanceof Error && (
    error.message.startsWith("Invalid JSON")
    || error.message.startsWith("Expected ")
    || error.message.startsWith("Requested hostId")
    || error.message.startsWith("ONTOMATO_MODEL_RUNTIME_TOKEN")
    || error.message === "Domain ID is required"
    || error.message === "Invalid runtime schema"
  )
    ? error.message
    : "Offline runtime upgrade failed";
  process.stderr.write(`${safeMessage}\n`);
  process.exit(1);
});
