// The admin app's sign-in gate, after sg-energy-twin's infra/gate.ts. The admin proxy forwards to LiteLLM only when
// the Easy Auth config this run applies and the one live on the app both sign every request in with the hub's sign-in
// app and fail closed. Until both do, as on the run that creates the app, the proxy runs without an upstream.

export const FIC_SECRET = "override-use-mi-fic-assertion-client-id";
export const issuerFor = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}/v2.0`;

/** The parts of authConfigs/current the gate reads. A live config read back from Azure has the same shape. */
export type AuthSpec = {
  platform?: { enabled?: boolean | undefined } | undefined;
  globalValidation?:
    | {
        unauthenticatedClientAction?: "RedirectToLoginPage" | "AllowAnonymous" | "Return401" | "Return403" | undefined;
        redirectToProvider?: string | undefined;
        excludedPaths?: string[] | undefined;
      }
    | undefined;
  httpSettings?: { requireHttps?: boolean | undefined } | undefined;
  identityProviders?:
    | {
        azureActiveDirectory?:
          | {
              enabled?: boolean | undefined;
              registration?:
                | {
                    clientId?: string | undefined;
                    clientSecretSettingName?: string | undefined;
                    openIdIssuer?: string | undefined;
                  }
                | undefined;
            }
          | undefined;
        [provider: string]: unknown;
      }
    | undefined;
};

export type Expected = { tenantId: string; signInClientId: string };

/** authConfigs/current: Microsoft sign-in for every path, HTTPS only, and the app identity's federated credential in
 *  place of a client secret. Who may pass is the admin proxy's group check. */
export function authSpec(expected: Expected): AuthSpec {
  return {
    platform: { enabled: true },
    globalValidation: {
      unauthenticatedClientAction: "RedirectToLoginPage",
      redirectToProvider: "azureactivedirectory",
    },
    httpSettings: { requireHttps: true },
    identityProviders: {
      azureActiveDirectory: {
        enabled: true,
        registration: {
          clientId: expected.signInClientId,
          clientSecretSettingName: FIC_SECRET,
          openIdIssuer: issuerFor(expected.tenantId),
        },
      },
    },
  };
}

/** Reasons the config does not sign every request in with the hub's sign-in app and fail closed (empty: it does). */
export function authProblems(auth: AuthSpec | undefined, expected: Expected): string[] {
  if (auth === undefined) return ["no auth config"];
  const out: string[] = [];
  if (auth.platform?.enabled !== true) out.push("platform.enabled is not true");
  const gv = auth.globalValidation;
  if (gv?.unauthenticatedClientAction !== "RedirectToLoginPage")
    out.push(`unauthenticatedClientAction is ${gv?.unauthenticatedClientAction}, not RedirectToLoginPage`);
  if ((gv?.excludedPaths ?? []).length > 0) out.push(`excludedPaths is not empty: ${gv?.excludedPaths?.join(", ")}`);
  if (auth.httpSettings?.requireHttps !== true) out.push("requireHttps is not true");
  const { azureActiveDirectory: aad, ...others } = auth.identityProviders ?? {};
  if (aad === undefined || aad.enabled === false) out.push("the Microsoft provider is not enabled");
  const reg = aad?.registration;
  if (reg?.clientId !== expected.signInClientId) out.push(`the clientId is ${reg?.clientId}, not the sign-in app`);
  if (reg?.openIdIssuer !== issuerFor(expected.tenantId)) out.push(`the issuer is ${reg?.openIdIssuer}`);
  if (reg?.clientSecretSettingName !== FIC_SECRET)
    out.push(`clientSecretSettingName is ${reg?.clientSecretSettingName}, not ${FIC_SECRET}`);
  const extra = Object.entries(others).filter(([, v]) => v !== undefined && v !== null);
  if (extra.length > 0) out.push(`other identity providers are configured: ${extra.map(([k]) => k).join(", ")}`);
  return out;
}

/** Whether the admin proxy may forward to LiteLLM. A problem in the planned config throws, since this run would apply
 *  it; a live config that is missing or open only holds the proxy closed until a later run finds it in place. */
export function adminGate(args: { planned: AuthSpec; live: AuthSpec | undefined; expected: Expected }): {
  forward: boolean;
  reasons: string[];
} {
  const planned = authProblems(args.planned, args.expected);
  if (planned.length > 0)
    throw new Error(`refusing to deploy the admin app: planned auth config: ${planned.join("; ")}`);
  const live = authProblems(args.live, args.expected).map((p) => `live auth config: ${p}`);
  return { forward: live.length === 0, reasons: live };
}
