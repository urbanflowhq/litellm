import { describe, expect, it } from "vitest";
import { adminGate, authProblems, authSpec, FIC_SECRET } from "./admin-auth.ts";

const expected = {
  tenantId: "903986ee-4650-4045-b737-0e2cc71ecc96",
  signInClientId: "5a5a5a5a-1b1b-4c4c-8d8d-9e9e9e9e9e9e",
};
const planned = authSpec(expected);

describe("the admin app's auth config", () => {
  it("as planned, signs every request in with the hub's sign-in app and fails closed", () => {
    expect(authProblems(planned, expected)).toEqual([]);
  });

  it.each([
    ["off", { ...planned, platform: { enabled: false } }, "platform.enabled"],
    [
      "anonymous",
      { ...planned, globalValidation: { unauthenticatedClientAction: "AllowAnonymous" as const } },
      "AllowAnonymous",
    ],
    [
      "excluding a path",
      { ...planned, globalValidation: { ...planned.globalValidation, excludedPaths: ["/ui"] } },
      "excludedPaths",
    ],
    ["over HTTP", { ...planned, httpSettings: { requireHttps: false } }, "requireHttps"],
    ["another app", authSpec({ ...expected, signInClientId: "6b6b6b6b-1b1b-4c4c-8d8d-9e9e9e9e9e9e" }), "clientId"],
    [
      "a client secret",
      {
        ...planned,
        identityProviders: {
          azureActiveDirectory: {
            enabled: true,
            registration: {
              ...planned.identityProviders?.azureActiveDirectory?.registration,
              clientSecretSettingName: "secret",
            },
          },
        },
      },
      FIC_SECRET,
    ],
    [
      "another provider",
      { ...planned, identityProviders: { ...planned.identityProviders, github: { enabled: true } } },
      "github",
    ],
  ])("is refused when %s", (_, auth, problem) => {
    expect(authProblems(auth, expected).join("; ")).toContain(problem);
  });

  it("holds the proxy closed while no config is live, and opens it once the live one passes", () => {
    expect(adminGate({ planned, live: undefined, expected })).toEqual({
      forward: false,
      reasons: ["live auth config: no auth config"],
    });
    expect(adminGate({ planned, live: planned, expected })).toEqual({ forward: true, reasons: [] });
  });

  it("refuses to deploy a planned config that does not fail closed", () => {
    expect(() => adminGate({ planned: { ...planned, platform: { enabled: false } }, live: planned, expected })).toThrow(
      /refusing/,
    );
  });
});
