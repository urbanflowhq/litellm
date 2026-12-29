import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.ts";

const gateEnv = {
  CLERK_ISSUER: "https://clerk.urbanflow.example",
  RESOURCE_URL: "https://litellm.urbanflow.example",
  LITELLM_URL: "http://localhost:4000",
  LITELLM_KEY: "gate-key",
  MASTER_KEY_SHA256: "ab".repeat(32),
};
const bootstrapEnv = {
  LITELLM_URL: "http://localhost:4000",
  LITELLM_KEY: "gate-key",
  LITELLM_MASTER_KEY: "master-key",
  END_USER_BUDGET_ID: "clerk-end-user",
  END_USER_BUDGET_USD: "5",
  END_USER_BUDGET_DURATION: "30d",
  END_USER_RPM: "30",
  GATE_KEY_BUDGET_USD: "100",
  GATE_KEY_BUDGET_DURATION: "30d",
  GATE_KEY_MODELS: "gpt-6-luna, deepseek-v4-flash",
};

describe("the gate's config", () => {
  it("holds the documented defaults", () => {
    expect(parseConfig("gate", gateEnv)).toEqual({
      issuer: "https://clerk.urbanflow.example",
      resourceUrl: "https://litellm.urbanflow.example",
      upstream: "http://localhost:4000",
      upstreamKey: "gate-key",
      port: 8080,
      maxBodyBytes: 2 * 1024 * 1024,
      maxInFlightPerUser: 4,
      maxInFlightPerKey: 32,
      masterKeyHash: "ab".repeat(32),
    });
  });

  it("keeps the resource URL byte for byte, as clients compare it", () => {
    expect(parseConfig("gate", { ...gateEnv, RESOURCE_URL: "https://litellm.urbanflow.example/v1" }).resourceUrl).toBe(
      "https://litellm.urbanflow.example/v1",
    );
  });

  it("refuses to start with the master key in its environment", () => {
    expect(() => parseConfig("gate", { ...gateEnv, LITELLM_MASTER_KEY: "master-key" })).toThrow(/must not reach/);
  });

  it("refuses an issuer over plain HTTP, whose key set anyone on the path could replace", () => {
    expect(() => parseConfig("gate", { ...gateEnv, CLERK_ISSUER: "http://clerk.urbanflow.example" })).toThrow(/https/);
  });

  for (const bad of [
    "litellm.urbanflow.example",
    "http://litellm.urbanflow.example",
    "https://litellm.urbanflow.example/",
    "https://x.example?a=1",
  ]) {
    it(`refuses the resource URL ${bad}, which no client sends as an exact resource`, () => {
      expect(() => parseConfig("gate", { ...gateEnv, RESOURCE_URL: bad })).toThrow(/RESOURCE_URL/);
    });
  }

  for (const name of ["MAX_BODY_BYTES", "MAX_IN_FLIGHT_PER_USER"]) {
    it(`refuses a ${name} that is not a positive integer`, () => {
      expect(() => parseConfig("gate", { ...gateEnv, [name]: "0" })).toThrow(name);
      expect(() => parseConfig("gate", { ...gateEnv, [name]: "1.5" })).toThrow(name);
    });
  }
});

describe("the bootstrap container's config", () => {
  it("reads the budget, the key's ceiling and its models", () => {
    expect(parseConfig("bootstrap", bootstrapEnv)).toEqual({
      upstream: "http://localhost:4000",
      upstreamKey: "gate-key",
      masterKey: "master-key",
      budget: { id: "clerk-end-user", maxBudgetUsd: 5, duration: "30d", rpm: 30 },
      gateKey: { maxBudgetUsd: 100, duration: "30d", models: ["gpt-6-luna", "deepseek-v4-flash"] },
      intervalMs: 300_000,
    });
  });

  it("refuses an empty model list, which LiteLLM reads as every model", () => {
    expect(() => parseConfig("bootstrap", { ...bootstrapEnv, GATE_KEY_MODELS: " , " })).toThrow(/GATE_KEY_MODELS/);
  });

  it("accepts unlimited for the individual spend cap and requires a numeric shared cap", () => {
    const config = parseConfig("bootstrap", { ...bootstrapEnv, END_USER_BUDGET_USD: "unlimited" });
    expect(config.budget.maxBudgetUsd).toBe("unlimited");
    expect(() => parseConfig("bootstrap", { ...bootstrapEnv, GATE_KEY_BUDGET_USD: "unlimited" })).toThrow(
      /GATE_KEY_BUDGET_USD/,
    );
  });

  for (const name of ["LITELLM_MASTER_KEY", "GATE_KEY_BUDGET_USD", "END_USER_BUDGET_USD"]) {
    it(`refuses to start without ${name}`, () => {
      expect(() => parseConfig("bootstrap", { ...bootstrapEnv, [name]: undefined })).toThrow(name);
    });
  }
});
