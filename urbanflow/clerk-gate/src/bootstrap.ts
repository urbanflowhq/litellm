import { createHash } from "node:crypto";
import type { BootstrapConfig } from "./config.ts";

type Answer = { status: number; body: unknown };
/** One call to LiteLLM's admin API with the master key: GET when `body` is undefined, POST otherwise. */
export type Admin = (path: string, body?: unknown) => Promise<Answer>;

export function adminApi(config: Pick<BootstrapConfig, "upstream" | "masterKey">): Admin {
  return async (path, body) => {
    const response = await fetch(`${config.upstream}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${config.masterKey}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
  };
}

const expectOk = (answer: Answer, what: string): unknown => {
  if (answer.status !== 200)
    throw new Error(`LiteLLM refused ${what} (${answer.status}): ${JSON.stringify(answer.body)}`);
  return answer.body;
};

type Row = Record<string, unknown>;
const sameList = (a: unknown, b: readonly string[]) =>
  Array.isArray(a) && a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** The fields of `wanted` whose value in `row` differs, so an update sends only what changed. */
function drift(row: Row, wanted: Row): Row {
  return Object.fromEntries(
    Object.entries(wanted).filter(([name, value]) =>
      Array.isArray(value) ? !sameList(row[name], value) : row[name] !== value,
    ),
  );
}

async function reconcileBudget(config: BootstrapConfig, admin: Admin): Promise<string[]> {
  const wanted = {
    max_budget: config.budget.maxBudgetUsd === "unlimited" ? null : config.budget.maxBudgetUsd,
    budget_duration: config.budget.duration,
    rpm_limit: config.budget.rpm,
  };
  const rows = expectOk(await admin("/budget/info", { budgets: [config.budget.id] }), "the budget lookup");
  const row = Array.isArray(rows) ? (rows[0] as Row | undefined) : undefined;
  if (row === undefined) {
    expectOk(await admin("/budget/new", { budget_id: config.budget.id, ...wanted }), "the end-user budget");
    return ["budget created"];
  }
  // An update that names budget_duration restarts the budget's reset clock, so it is sent only when it changed.
  const changed = drift(row, wanted);
  if (Object.keys(changed).length === 0) return [];
  expectOk(await admin("/budget/update", { budget_id: config.budget.id, ...changed }), "the budget update");
  return [`budget updated: ${Object.keys(changed).join(", ")}`];
}

async function reconcileKey(config: BootstrapConfig, admin: Admin): Promise<string[]> {
  const hash = createHash("sha256").update(config.upstreamKey).digest("hex");
  const wanted = {
    // What key_type llm_api sets: inference routes only.
    allowed_routes: ["llm_api_routes"],
    models: config.gateKey.models,
    max_budget: config.gateKey.maxBudgetUsd,
    budget_duration: config.gateKey.duration,
  };
  // By hash, so the key itself never sits in a URL.
  const found = await admin(`/key/info?key=${hash}`);
  const info = found.status === 200 ? ((found.body as { info?: Row }).info ?? {}) : undefined;
  if (found.status !== 404 && info === undefined) expectOk(found, "the key lookup");
  if (info === undefined || info.status === "deleted") {
    // The alias carries the key's hash, so a rotated key never collides with the one the old revision still uses.
    const { allowed_routes: _, ...limits } = wanted;
    const generate = { key: config.upstreamKey, key_alias: `clerk-gate-${hash.slice(0, 12)}`, key_type: "llm_api" };
    expectOk(await admin("/key/generate", { ...generate, ...limits }), "the gate key");
    return ["key created"];
  }
  // A blocked key stays blocked: blocking it is the operator's way to stop all traffic.
  const changed = drift(info, wanted);
  if (Object.keys(changed).length === 0) return [];
  expectOk(await admin("/key/update", { key: config.upstreamKey, ...changed }), "the key update");
  return [`key updated: ${Object.keys(changed).join(", ")}`];
}

/**
 * Brings LiteLLM to the state the gate needs from any earlier state, and changes nothing once it is there: the
 * end-user budget row holds the configured limits, and the gate's key exists, may call inference routes and the
 * configured models only, and has the configured ceiling. It never deletes a key.
 */
export async function reconcile(config: BootstrapConfig, admin: Admin = adminApi(config)): Promise<string[]> {
  return [...(await reconcileBudget(config, admin)), ...(await reconcileKey(config, admin))];
}
