import * as pulumi from "@pulumi/pulumi";
import { createLitellm } from "./litellm.ts";
import { parseStack } from "./stack.ts";

const { cfg, digest } = parseStack(new pulumi.Config(), pulumi.getStack(), process.env);
const litellm = createLitellm(cfg, digest);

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
