import type * as pulumi from "@pulumi/pulumi";
import type { EndUserBudget, GateKeyLimits } from "../clerk-gate/src/config.ts";
import { DIGEST } from "./image.ts";
import type { AdminConfig, LitellmConfig, MintedKeyLimits } from "./litellm.ts";
import { KEYED_PROVIDERS } from "./models.ts";

/** The stack's config as Pulumi reads it: a value is a string, an object is parsed YAML. */
export type StackReader = {
  get(key: string): string | undefined;
  getObject<T>(key: string): T | undefined;
  getSecret(key: string): pulumi.Output<string> | undefined;
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the program deploys: the stack config and the deploy run's environment, checked. Throws on the first problem. */
export function parseStack(
  read: StackReader,
  stack: string,
  env: Record<string, string | undefined>,
): { cfg: LitellmConfig; digest: string | undefined } {
  const require = (key: string): string => {
    const value = read.get(key);
    if (value === undefined || value === "") throw new Error(`config ${key} is not set`);
    return value;
  };
  const requireObject = <T>(key: string): T => {
    const value = read.getObject<T>(key);
    if (value === undefined) throw new Error(`config ${key} is not set`);
    return value;
  };
  const guidValue = (key: string, value: string | undefined): string => {
    if (value === undefined || !GUID.test(value) || /^[0-]+$/.test(value))
      throw new Error(`config ${key} must be a real GUID, not ${value}`);
    return value;
  };
  const guid = (key: string): string => guidValue(key, require(key));
  const issuer = require("clerkIssuer");
  if (!URL.canParse(issuer) || new URL(issuer).origin !== issuer || !issuer.startsWith("https://"))
    throw new Error(`config clerkIssuer must be an https origin with no path, not ${issuer}`);

  const customDomain = read.getObject<{ host: string; bound: boolean }>("customDomain");
  // Kept byte for byte: the desktop app compares the metadata's resource with its own string, and Clerk copies the
  // requested resource into aud, so neither may gain the trailing slash URL parsing adds.
  const resourceUrl = require("resourceUrl");
  const resource = URL.canParse(resourceUrl) ? new URL(resourceUrl) : undefined;
  if (resource?.protocol !== "https:" || resource.search !== "" || resource.hash !== "" || resourceUrl.endsWith("/"))
    throw new Error(
      `config resourceUrl must be an https URL with no trailing slash, query, or fragment: ${resourceUrl}`,
    );
  if (customDomain !== undefined && resource.host !== customDomain.host)
    throw new Error(
      `config resourceUrl ${resourceUrl} must be on customDomain ${customDomain.host}, where clients call`,
    );

  const adminRaw = read.getObject<Partial<AdminConfig>>("admin");
  const admin: AdminConfig | undefined =
    adminRaw === undefined
      ? undefined
      : {
          tenantId: guidValue("admin.tenantId", adminRaw.tenantId),
          signInClientId: guidValue("admin.signInClientId", adminRaw.signInClientId),
          groupId: guidValue("admin.groupId", adminRaw.groupId),
          domain: adminRaw.domain,
        };
  if (admin?.domain !== undefined && admin.domain.host === customDomain?.host)
    throw new Error(`config admin.domain ${admin.domain.host} must differ from customDomain, where the gate serves`);

  // A provider named here must have its key. A key that goes missing fails the deploy instead of dropping the models
  // that clients already use.
  const keyedProviders = (read.getObject<string[]>("keyedProviders") ?? []).map((name) => {
    const provider = KEYED_PROVIDERS.find((candidate) => candidate.name === name);
    if (provider === undefined) throw new Error(`config keyedProviders names ${name}, which models.ts does not define`);
    // A Pulumi secret (`pulumi config set --secret litellm:anthropicApiKey`), or, as only the deploy identity can
    // encrypt with the stack's key, a GitHub environment secret the deploy workflow passes in by env name.
    const key = read.getSecret(provider.config) ?? (env[provider.env] || undefined);
    if (key === undefined)
      throw new Error(
        `${name} is in litellm:keyedProviders, but its key is missing. Add the secret ${provider.env} to the ` +
          `${stack} environment of this GitHub repository (Settings, Environments, ${stack}), then run the deploy ` +
          `again. To stop serving ${name} instead, remove it from litellm:keyedProviders in Pulumi.${stack}.yaml.`,
      );
    return { ...provider, key };
  });

  // As with a provider's key: a header that goes missing fails the deploy instead of silently ending the traces.
  const tracingRaw = read.getObject<{ endpoint?: string }>("tracing");
  const endpoint = tracingRaw?.endpoint ?? "";
  if (tracingRaw !== undefined && (!endpoint.startsWith("https://") || !URL.canParse(endpoint)))
    throw new Error(`config tracing.endpoint must be an https URL, not ${endpoint}`);
  const headers = env.SIGNOZ_OTLP_HEADERS || undefined;
  if (tracingRaw !== undefined && headers === undefined)
    throw new Error(
      `litellm:tracing is set, but its credential is missing. Add the secret SIGNOZ_OTLP_HEADERS to the ${stack} ` +
        `environment of this GitHub repository, then run the deploy again. To stop sending traces instead, remove ` +
        `litellm:tracing from Pulumi.${stack}.yaml.`,
    );
  const tracing = tracingRaw === undefined || headers === undefined ? undefined : { endpoint, headers };

  // The gate image the deploy workflow has just built from this commit and pushed. Only the run that creates the
  // registry goes without one, and says so with registryOnly: a missing digest must never remove a running app.
  const digest = env.IMAGE_DIGEST || read.get("imageDigest");
  const registryOnly = read.get("registryOnly") === "true";
  if (digest !== undefined && !DIGEST.test(digest))
    throw new Error(`the gate image digest must be sha256:<64 hex>, not ${digest}`);
  if (digest === undefined && !registryOnly)
    throw new Error(
      "no gate image digest; only the run that creates the registry may go without one, with registryOnly",
    );
  if (digest !== undefined && registryOnly) throw new Error("registryOnly is set together with a gate image digest");

  const mintedKeys = requireObject<MintedKeyLimits>("mintedKeys");
  const { defaultBudgetUsd, maxBudgetUsd, maxDays } = mintedKeys;
  if (!(defaultBudgetUsd > 0 && defaultBudgetUsd <= maxBudgetUsd && Number.isInteger(maxDays) && maxDays > 0))
    throw new Error("config mintedKeys needs 0 < defaultBudgetUsd <= maxBudgetUsd and a whole number of maxDays");

  const cfg: LitellmConfig = {
    env: stack,
    resourceGroupName: require("resourceGroupName"),
    owner: require("owner"),
    costCenter: require("costCenter"),
    pullIdentityId: require("pullIdentityId"),
    appIdentityId: require("appIdentityId"),
    appIdentityClientId: guid("appIdentityClientId"),
    clerkIssuer: issuer,
    resourceUrl,
    endUserBudget: { id: "clerk-end-user", ...requireObject<Omit<EndUserBudget, "id">>("endUserBudget") },
    gateKey: requireObject<Omit<GateKeyLimits, "models">>("gateKeyBudget"),
    mintedKeys,
    customDomain,
    keyedProviders,
    // Scale to zero: an idle nonprod costs nothing, and the first request after idle waits for LiteLLM to start.
    minReplicas: Number(read.get("minReplicas") ?? "0"),
    admin,
    tracing,
  };
  return { cfg, digest };
}
