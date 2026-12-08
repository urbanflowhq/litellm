import * as pulumi from "@pulumi/pulumi";
import { describe, expect, it } from "vitest";
import { parseStack, type StackReader } from "./stack.ts";

const DIGEST = `sha256:${"ab".repeat(32)}`;
const base: Record<string, unknown> = {
  resourceGroupName: "uf-litellm-nonprod",
  owner: "developers",
  costCenter: "product",
  pullIdentityId: "/pull",
  appIdentityId: "/app",
  appIdentityClientId: "12121212-3434-4565-8787-909090909090",
  clerkIssuer: "https://clerk.urbanflow.example",
  resourceUrl: "https://litellm.urbanflow.example",
  customDomain: { host: "litellm.urbanflow.example", bound: false },
  endUserBudget: { maxBudgetUsd: 5, duration: "30d", rpm: 30 },
  gateKeyBudget: { maxBudgetUsd: 100, duration: "30d" },
};
const reader = (values: Record<string, unknown>): StackReader => ({
  get: (key) => (values[key] === undefined ? undefined : String(values[key])),
  getObject: <T>(key: string) => values[key] as T | undefined,
  getSecret: (key) => (values[key] === undefined ? undefined : pulumi.secret(String(values[key]))),
});
const parse = (overrides: Record<string, unknown> = {}, env: Record<string, string> = { IMAGE_DIGEST: DIGEST }) =>
  parseStack(reader({ ...base, ...overrides }), "nonprod", env);

describe("the stack config", () => {
  it("reads the nonprod shape, keeping the resource URL as written", () => {
    const { cfg, digest } = parse();
    expect(digest).toBe(DIGEST);
    expect(cfg.resourceUrl).toBe("https://litellm.urbanflow.example");
    expect(cfg.gateKey).toEqual({ maxBudgetUsd: 100, duration: "30d" });
    expect(cfg.endUserBudget).toEqual({ id: "clerk-end-user", maxBudgetUsd: 5, duration: "30d", rpm: 30 });
  });

  it("refuses to run without a gate image, which would remove the app", () => {
    expect(() => parse({}, {})).toThrow(/no gate image digest/);
  });

  it("goes without the app only when registryOnly says so, and never with a digest too", () => {
    expect(parse({ registryOnly: "true" }, {}).digest).toBeUndefined();
    expect(() => parse({ registryOnly: "true" })).toThrow(/registryOnly/);
  });

  it("fails when a configured provider's key is missing, instead of dropping its models", () => {
    expect(() => parse({ keyedProviders: ["anthropic"] })).toThrow(
      /add the secret ANTHROPIC_API_KEY to the nonprod environment of this GitHub repository/i,
    );
    const fromEnv = parse({ keyedProviders: ["anthropic"] }, { IMAGE_DIGEST: DIGEST, ANTHROPIC_API_KEY: "k" });
    expect(fromEnv.cfg.keyedProviders.map((provider) => provider.name)).toEqual(["anthropic"]);
    expect(parse().cfg.keyedProviders).toEqual([]);
  });

  it("refuses a provider models.ts does not define", () => {
    expect(() => parse({ keyedProviders: ["mistral"] })).toThrow(/does not define/);
  });

  for (const bad of [
    "https://litellm.urbanflow.example/",
    "http://litellm.urbanflow.example",
    "litellm.urbanflow.example",
  ])
    it(`refuses the resource URL ${bad}, which clients would not match byte for byte`, () => {
      expect(() => parse({ resourceUrl: bad })).toThrow(/resourceUrl/);
    });

  it("refuses a resource URL off the custom domain clients call", () => {
    expect(() => parse({ resourceUrl: "https://other.urbanflow.example" })).toThrow(/customDomain/);
  });

  it("refuses the placeholder identity", () => {
    expect(() => parse({ appIdentityClientId: "00000000-0000-0000-0000-000000000000" })).toThrow(/real GUID/);
  });
});
