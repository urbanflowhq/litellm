import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createAdmin, createWake } from "./admin.ts";
import { createVerifier } from "./auth.ts";
import { reconcile } from "./bootstrap.ts";
import { type AdminConfig, type BootstrapConfig, type GateConfig, isRole, parseConfig } from "./config.ts";
import { cached, createGate, keyWorks } from "./gate.ts";
import { withMintedKeys } from "./minted-keys.ts";

const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
const RETRY_MS = 5000;

function serveGate(config: GateConfig): void {
  const ready = cached(keyWorks(config), 5000);
  const verify = withMintedKeys(createVerifier(config), config);
  const server = createServer(createGate({ config, verify, ready, log }));
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  // Container Apps closes idle connections after four minutes; outlive it so the gate never closes first.
  server.keepAliveTimeout = 250_000;
  server.listen(config.port, () => log({ listening: config.port }));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}

function serveAdmin(config: AdminConfig): void {
  const server = createServer(createAdmin({ config, log, wake: createWake(config) }));
  server.headersTimeout = 10_000;
  // Long enough to start LiteLLM from zero and then answer.
  server.requestTimeout = config.wakeTimeoutMs + config.upstreamTimeoutMs;
  server.keepAliveTimeout = 250_000;
  server.listen(config.port, () => log({ listening: config.port, forwarding: config.upstream !== undefined }));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}

async function runBootstrap(config: BootstrapConfig): Promise<never> {
  process.on("SIGTERM", () => process.exit(0));
  for (;;) {
    try {
      const changes = await reconcile(config);
      log({ reconciled: changes });
      await sleep(config.intervalMs);
    } catch (error) {
      // LiteLLM starts in the same replica and takes longer; the gate reports unready until this succeeds.
      log({ reconcile: error instanceof Error ? error.message : "failed" });
      await sleep(RETRY_MS);
    }
  }
}

const role = process.argv[2];
if (!isRole(role)) throw new Error(`usage: main.js gate|bootstrap|admin, not ${role}`);
if (role === "gate") serveGate(parseConfig("gate", process.env));
else if (role === "admin") serveAdmin(parseConfig("admin", process.env));
else await runBootstrap(parseConfig("bootstrap", process.env));
