import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type Admin, adminApi, reconcile } from "./bootstrap.ts";
import type { BootstrapConfig } from "./config.ts";

const GATE_KEY = "sk-gate-key-for-tests";
const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

const config: BootstrapConfig = {
  upstream: "http://127.0.0.1:9",
  upstreamKey: GATE_KEY,
  masterKey: "master",
  budget: { id: "clerk-end-user", maxBudgetUsd: 5, duration: "30d", rpm: 30 },
  gateKey: { maxBudgetUsd: 100, duration: "30d", models: ["gpt-6-luna", "deepseek-v4-flash"] },
  intervalMs: 1000,
};

type Row = Record<string, unknown>;
/** A stand-in for LiteLLM's budget and key tables and the admin routes that write them, as the pinned image does. */
function fakeLitellm(seed: { budgets?: Row[]; keys?: (Row & { hash: string })[] } = {}) {
  let resets = 0;
  const budgets = new Map<string, Row>((seed.budgets ?? []).map((row) => [row.budget_id as string, { ...row }]));
  const keys = new Map<string, Row>((seed.keys ?? []).map(({ hash, ...row }) => [hash, { status: "active", ...row }]));
  const writes: string[] = [];
  const admin: Admin = async (path, body) => {
    const data = (body ?? {}) as Row;
    const ok = (answer: unknown) => ({ status: 200, body: answer });
    if (path !== "/budget/info" && body !== undefined) writes.push(path);
    if (path === "/budget/info")
      return ok((data.budgets as string[]).flatMap((id) => (budgets.has(id) ? [budgets.get(id)] : [])));
    if (path === "/budget/new") {
      if (budgets.has(data.budget_id as string)) return { status: 400, body: {} };
      budgets.set(data.budget_id as string, { ...data, budget_reset_at: `reset-${++resets}` });
      return ok({});
    }
    if (path === "/budget/update") {
      const row = budgets.get(data.budget_id as string) as Row;
      Object.assign(row, data, "budget_duration" in data ? { budget_reset_at: `reset-${++resets}` } : {});
      return ok(row);
    }
    if (path.startsWith("/key/info?key=")) {
      const info = keys.get(path.slice("/key/info?key=".length));
      return info === undefined ? { status: 404, body: {} } : ok({ info });
    }
    if (path === "/key/generate") {
      const aliases = [...keys.values()].filter((row) => row.status !== "deleted").map((row) => row.key_alias);
      if (aliases.includes(data.key_alias) || data.key_type !== "llm_api") return { status: 400, body: {} };
      const { key, key_type: _, ...rest } = data;
      keys.set(hashOf(key as string), {
        ...rest,
        allowed_routes: ["llm_api_routes"],
        status: "active",
        reset: ++resets,
      });
      return ok({});
    }
    if (path === "/key/update") {
      const { key, ...rest } = data;
      const row = keys.get(hashOf(key as string)) as Row;
      Object.assign(row, rest, "budget_duration" in rest ? { reset: ++resets } : {});
      return ok(row);
    }
    return { status: 404, body: {} };
  };
  return { admin, budgets, keys, writes };
}

const wantedKey = {
  allowed_routes: ["llm_api_routes"],
  models: config.gateKey.models,
  max_budget: 100,
  budget_duration: "30d",
  status: "active",
};

describe("reconcile", () => {
  it("creates the budget and a capped inference-only key on an empty LiteLLM, then writes nothing", async () => {
    const litellm = fakeLitellm();
    expect(await reconcile(config, litellm.admin)).toEqual(["budget created", "key created"]);
    expect(litellm.budgets.get("clerk-end-user")).toMatchObject({
      max_budget: 5,
      budget_duration: "30d",
      rpm_limit: 30,
    });
    expect(litellm.keys.get(hashOf(GATE_KEY))).toMatchObject(wantedKey);
    const before = structuredClone([...litellm.budgets, ...litellm.keys]);
    litellm.writes.length = 0;
    expect(await reconcile(config, litellm.admin)).toEqual([]);
    expect(litellm.writes).toEqual([]);
    expect([...litellm.budgets, ...litellm.keys]).toEqual(before);
  });

  it("puts back a key someone widened, without restarting its budget window when the duration still matches", async () => {
    const litellm = fakeLitellm({
      keys: [
        {
          hash: hashOf(GATE_KEY),
          key_alias: "clerk-gate",
          allowed_routes: ["llm_api_routes", "management_routes"],
          models: [],
          max_budget: null,
          budget_duration: "30d",
          reset: "original",
        },
      ],
    });
    expect(await reconcile(config, litellm.admin)).toEqual([
      "budget created",
      "key updated: allowed_routes, models, max_budget",
    ]);
    expect(litellm.keys.get(hashOf(GATE_KEY))).toMatchObject({ ...wantedKey, reset: "original" });
  });

  it("accepts the same models in another order", async () => {
    const litellm = fakeLitellm();
    await reconcile(config, litellm.admin);
    (litellm.keys.get(hashOf(GATE_KEY)) as Row).models = [...config.gateKey.models].reverse();
    expect(await reconcile(config, litellm.admin)).toEqual([]);
  });

  it("changes only the budget limits that drifted, so the reset clock survives an rpm change", async () => {
    const litellm = fakeLitellm({
      budgets: [
        {
          budget_id: "clerk-end-user",
          max_budget: 5,
          budget_duration: "30d",
          rpm_limit: 999,
          budget_reset_at: "original",
        },
      ],
    });
    expect((await reconcile(config, litellm.admin))[0]).toBe("budget updated: rpm_limit");
    expect(litellm.budgets.get("clerk-end-user")).toMatchObject({ rpm_limit: 30, budget_reset_at: "original" });
  });

  it("applies a new budget duration", async () => {
    const litellm = fakeLitellm({
      budgets: [{ budget_id: "clerk-end-user", max_budget: 5, budget_duration: "7d", rpm_limit: 30 }],
    });
    await reconcile(config, litellm.admin);
    expect(litellm.budgets.get("clerk-end-user")?.budget_duration).toBe("30d");
  });

  it("clears the individual spend cap and raises the shared cap in place", async () => {
    const litellm = fakeLitellm();
    await reconcile(config, litellm.admin);
    const budgetBefore = { ...litellm.budgets.get(config.budget.id) };
    const keyBefore = { ...litellm.keys.get(hashOf(GATE_KEY)) };
    const newConfig: BootstrapConfig = {
      ...config,
      budget: { ...config.budget, maxBudgetUsd: "unlimited" },
      gateKey: { ...config.gateKey, maxBudgetUsd: 1000 },
    };

    await reconcile(newConfig, litellm.admin);
    expect(litellm.budgets.get(config.budget.id)).toEqual({ ...budgetBefore, max_budget: null });
    expect(litellm.keys.get(hashOf(GATE_KEY))).toEqual({ ...keyBefore, max_budget: 1000 });
    expect(await reconcile(newConfig, litellm.admin)).toEqual([]);
  });

  it("creates a rotated key beside the old one, which a live revision may still use, and deletes nothing", async () => {
    const litellm = fakeLitellm();
    await reconcile({ ...config, upstreamKey: "sk-the-old-key" }, litellm.admin);
    expect(await reconcile(config, litellm.admin)).toEqual(["key created"]);
    expect(litellm.keys.get(hashOf("sk-the-old-key"))?.status).toBe("active");
    expect(litellm.keys.get(hashOf(GATE_KEY))).toMatchObject(wantedKey);
  });

  it("leaves a blocked key blocked", async () => {
    const litellm = fakeLitellm();
    await reconcile(config, litellm.admin);
    (litellm.keys.get(hashOf(GATE_KEY)) as Row).blocked = true;
    await reconcile(config, litellm.admin);
    expect(litellm.keys.get(hashOf(GATE_KEY))?.blocked).toBe(true);
  });

  it("creates the key again after it was deleted", async () => {
    const litellm = fakeLitellm({ keys: [{ hash: hashOf(GATE_KEY), status: "deleted", key_alias: "x" }] });
    expect(await reconcile(config, litellm.admin)).toContain("key created");
    expect(litellm.keys.get(hashOf(GATE_KEY))).toMatchObject(wantedKey);
  });

  it("fails when LiteLLM refuses a write, so the gate stays unready", async () => {
    const litellm = fakeLitellm();
    const refusing: Admin = async (path, body) =>
      path === "/key/generate" ? { status: 500, body: { error: "db down" } } : litellm.admin(path, body);
    await expect(reconcile(config, refusing)).rejects.toThrow(/gate key \(500\)/);
  });

  it("fails while LiteLLM is not up", async () => {
    await expect(reconcile(config, adminApi(config))).rejects.toThrow();
  });

  it("looks the key up by its hash, so the key never sits in a URL", async () => {
    const paths: string[] = [];
    const litellm = fakeLitellm();
    await reconcile(config, async (path, body) => {
      paths.push(path);
      return litellm.admin(path, body);
    });
    expect(paths.join(" ")).not.toContain(GATE_KEY);
  });
});
