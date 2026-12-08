import * as azure from "@pulumi/azure-native";
import * as pulumi from "@pulumi/pulumi";
import type { AuthSpec } from "./admin-auth.ts";
import { createLitellm, names } from "./litellm.ts";
import { parseStack } from "./stack.ts";

const { cfg, digest } = parseStack(new pulumi.Config(), pulumi.getStack(), process.env);

// The auth config Azure enforces on the admin app now. Any error, such as the app not existing yet, counts as none.
async function liveAdminAuth(): Promise<AuthSpec | undefined> {
  try {
    return (await azure.app.getContainerAppsAuthConfig({
      resourceGroupName: cfg.resourceGroupName,
      containerAppName: names(cfg.env).admin,
      authConfigName: "current",
    })) as unknown as AuthSpec;
  } catch {
    return undefined;
  }
}

const litellm = createLitellm(
  cfg,
  digest,
  cfg.admin === undefined || digest === undefined ? undefined : await liveAdminAuth(),
);

export const registryLoginServer = litellm.registry.loginServer;
export const foundryEndpoint = litellm.foundry.properties.apply((properties) => properties.endpoint);
// Send these two to the hub for the DNS records: CNAME <customDomain> -> appFqdn, TXT asuid.<customDomain>.
export const appFqdn = litellm.appFqdn;
export const customDomainVerificationId = litellm.environment.customDomainConfiguration.apply(
  (c) => c?.customDomainVerificationId,
);
// The configuration holds the app's secrets, so all of it is marked secret; its host name is not one.
export const appUrl = litellm.app
  ? cfg.customDomain?.bound
    ? `https://${cfg.customDomain.host}`
    : pulumi.unsecret(pulumi.interpolate`https://${litellm.app.configuration.apply((c) => c?.ingress?.fqdn)}`)
  : undefined;
export const imageDigest = digest;
// Send this to the hub for the admin host's CNAME, as appFqdn for the gate's.
export const adminFqdn = cfg.admin === undefined ? undefined : litellm.adminFqdn;
export const adminUrl = litellm.admin?.url;
// False until a run finds Easy Auth live on the admin app; the next run then lets the proxy forward.
export const adminForwarding = litellm.admin?.forwarding;
