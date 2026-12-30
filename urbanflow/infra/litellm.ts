import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as azure from "@pulumi/azure-native";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type { EndUserBudget, GateKeyLimits } from "../clerk-gate/src/config.ts";
import { type AuthSpec, adminGate, authSpec, FIC_SECRET } from "./admin-auth.ts";
import { LITELLM_IMAGE } from "./image.ts";
import { litellmConfig, modelNames, tracingEnv } from "./litellm-config.ts";
import { FOUNDRY_MODELS, type KeyedProvider } from "./models.ts";

const APP = "litellm";
// The registry and the log workspace. Neither has to share a region with what uses it.
const HOME_LOCATION = "southeastasia";
// The network and everything in it: the environment, its app and the database. southeastasia refuses new Burstable
// Postgres servers on this subscription (SkuNotAvailable since 2026-12-08, support request open). eastasia refused
// nothing, but Anthropic and OpenAI do not serve Hong Kong: Anthropic answered 403 "Request not allowed". japaneast
// has Burstable Postgres and both providers, so the set runs there until southeastasia is granted. Moving is a change
// of this constant: the names below carry its code.
const REGION_CODES = { southeastasia: "sg", eastasia: "hk", japaneast: "jp" } as const;
const LOCATION: keyof typeof REGION_CODES = "japaneast";
// Offers every model in FOUNDRY_MODELS as GlobalStandard, which southeastasia does not (checked 2026-12-08).
const FOUNDRY_LOCATION = "eastus2";
const GATE_REPOSITORY = "clerk-gate";
export const GATE_PORT = 8080;
export const LITELLM_PORT = 4000;
const CONFIG_DIR = "/etc/litellm";
const DATABASE = "litellm";
const DATABASE_ADMIN = "litellm";
// The LiteLLM image's system CA bundle, which holds both roots Azure's Postgres certificates chain to.
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const ADDRESS_SPACE = {
  network: "10.10.0.0/24",
  environment: "10.10.0.0/27",
  database: "10.10.0.32/28",
};

export type LitellmConfig = {
  env: string;
  resourceGroupName: string;
  owner: string;
  costCenter: string;
  // From the hub's vending outputs. The hub creates both identities and grants their roles; this program attaches them.
  pullIdentityId: string;
  appIdentityId: string;
  appIdentityClientId: string;
  /** The Clerk instance's Frontend API URL. */
  clerkIssuer: string;
  /** The URL clients call and name as the token's resource, byte for byte. */
  resourceUrl: string;
  endUserBudget: EndUserBudget;
  /** The ceiling on the gate's key. Its models are the configured ones. */
  gateKey: Omit<GateKeyLimits, "models">;
  /** What a key minted in the admin dashboard may spend per 30 days, and how long it lives. */
  mintedKeys: MintedKeyLimits;
  // The custom domain, once DNS has its CNAME and asuid TXT records; bound once its managed certificate exists.
  customDomain?: { host: string; bound: boolean } | undefined;
  /** Providers whose key is set, each with the key. */
  keyedProviders: readonly (KeyedProvider & { key: pulumi.Input<string> })[];
  minReplicas: number;
  /** Where LiteLLM sends its traces, and the header that authorizes it. No traces without it. */
  tracing?: { endpoint: string; headers: pulumi.Input<string> } | undefined;
  /** LiteLLM's admin UI, served by a second app behind Easy Auth. From the hub's vending outputs and the directory. */
  admin?: AdminConfig | undefined;
};

export type MintedKeyLimits = { defaultBudgetUsd: number; maxBudgetUsd: number; maxDays: number };

export type AdminConfig = {
  tenantId: string;
  /** The hub's web sign-in app for this deployment, whose federated credential trusts the app identity. */
  signInClientId: string;
  /** The Entra group whose members may use the dashboard. */
  groupId: string;
  domain?: { host: string; bound: boolean } | undefined;
};

export const names = (env: string) => {
  const base = `uf-${APP}-${env}`;
  const regional = `${base}-${REGION_CODES[LOCATION]}`;
  return {
    base,
    registry: base.replaceAll("-", ""),
    environment: `${regional}-env`,
    logs: `${base}-logs`,
    app: `${regional}-api`,
    admin: `${regional}-admin`,
    database: `${regional}-pg`,
    network: `${regional}-vnet`,
    databaseZone: `${base}-pg.private.postgres.database.azure.com`,
    foundry: `${base}-ai`,
  };
};

const TRACE_EXPORT = readFileSync(new URL("./trace_export.py", import.meta.url), "utf8");
const KEY_POLICY = readFileSync(new URL("./key_policy.py", import.meta.url), "utf8");

const sha256 = (value: pulumi.Output<string>) => value.apply((text) => createHash("sha256").update(text).digest("hex"));

// Letters and digits only: one of these is embedded in a connection URL, and the others are sent as bearer tokens.
const secret = (name: string, opts?: pulumi.CustomResourceOptions) =>
  new random.RandomPassword(name, { length: 48, special: false }, opts).result;

/** A managed certificate for `host`. It needs the host on an app first, and binding needs the certificate: one run
 *  adds the host unbound and creates this after the app, and a later run with `bound` binds it. */
const managedCertificate =
  (
    name: string,
    common: { resourceGroupName: string; location: string },
    environment: azure.app.ManagedEnvironment,
    host: string,
  ) =>
  (app: azure.app.ContainerApp | undefined) =>
    new azure.app.ManagedCertificate(
      name,
      {
        ...common,
        environmentName: environment.name,
        managedCertificateName: host.replaceAll(".", "-"),
        properties: { subjectName: host, domainControlValidation: "CNAME" },
      },
      app === undefined ? {} : { dependsOn: [app] },
    );

const customDomains = (domain: { host: string } | undefined, bound: azure.app.ManagedCertificate | undefined) =>
  domain === undefined
    ? {}
    : {
        customDomains: [
          bound
            ? { name: domain.host, bindingType: "SniEnabled", certificateId: bound.id }
            : { name: domain.host, bindingType: "Disabled" },
        ],
      };

export function createLitellm(cfg: LitellmConfig, gateDigest: string | undefined, liveAdminAuth?: AuthSpec) {
  const n = names(cfg.env);
  const tags = { app: APP, env: cfg.env, owner: cfg.owner, "cost-center": cfg.costCenter, "managed-by": APP };
  const common = { resourceGroupName: cfg.resourceGroupName, location: LOCATION, tags };

  const logs = new azure.operationalinsights.Workspace("logs", {
    ...common,
    location: HOME_LOCATION,
    workspaceName: n.logs,
    sku: { name: "PerGB2018" },
    retentionInDays: 30,
  });
  const logsKey = azure.operationalinsights.getSharedKeysOutput({
    resourceGroupName: cfg.resourceGroupName,
    workspaceName: logs.name,
  }).primarySharedKey;

  const registry = new azure.containerregistry.Registry("registry", {
    ...common,
    location: HOME_LOCATION,
    registryName: n.registry,
    sku: { name: "Basic" },
    adminUserEnabled: false,
  });

  const network = new azure.network.VirtualNetwork("network", {
    ...common,
    virtualNetworkName: n.network,
    addressSpace: { addressPrefixes: [ADDRESS_SPACE.network] },
  });
  const environmentSubnet = new azure.network.Subnet("environment-subnet", {
    resourceGroupName: cfg.resourceGroupName,
    virtualNetworkName: network.name,
    subnetName: "environment",
    addressPrefix: ADDRESS_SPACE.environment,
    delegations: [{ name: "container-apps", serviceName: "Microsoft.App/environments" }],
  });
  // Azure can refuse concurrent subnet writes on one network, so the second subnet waits for the first.
  const databaseSubnet = new azure.network.Subnet(
    "database-subnet",
    {
      resourceGroupName: cfg.resourceGroupName,
      virtualNetworkName: network.name,
      subnetName: "database",
      addressPrefix: ADDRESS_SPACE.database,
      delegations: [{ name: "postgres", serviceName: "Microsoft.DBforPostgreSQL/flexibleServers" }],
      // Postgres adds this endpoint for its WAL uploads when the server is created. Declared so a later update of the
      // subnet does not remove it.
      serviceEndpoints: [{ service: "Microsoft.Storage" }],
    },
    { dependsOn: [environmentSubnet] },
  );
  const databaseZone = new azure.privatedns.PrivateZone("database-zone", {
    resourceGroupName: cfg.resourceGroupName,
    privateZoneName: n.databaseZone,
    location: "global",
    tags,
  });
  const databaseZoneLink = new azure.privatedns.VirtualNetworkLink("database-zone-link", {
    resourceGroupName: cfg.resourceGroupName,
    privateZoneName: databaseZone.name,
    virtualNetworkLinkName: n.network,
    location: "global",
    virtualNetwork: { id: network.id },
    registrationEnabled: false,
    tags,
  });

  const environment = new azure.app.ManagedEnvironment("env", {
    ...common,
    environmentName: n.environment,
    workloadProfiles: [{ name: "Consumption", workloadProfileType: "Consumption" }],
    // External, so the gate's ingress keeps the environment's public address.
    vnetConfiguration: { infrastructureSubnetId: environmentSubnet.id, internal: false },
    appLogsConfiguration: {
      destination: "log-analytics",
      logAnalyticsConfiguration: { customerId: logs.customerId, sharedKey: pulumi.secret(logsKey) },
    },
  });

  const databasePassword = secret("database-password");
  const database = new azure.dbforpostgresql.Server(
    "database",
    {
      ...common,
      serverName: n.database,
      version: "16",
      sku: { name: "Standard_B1ms", tier: "Burstable" },
      storage: { storageSizeGB: 32 },
      backup: { backupRetentionDays: 7, geoRedundantBackup: "Disabled" },
      highAvailability: { mode: "Disabled" },
      administratorLogin: DATABASE_ADMIN,
      administratorLoginPassword: databasePassword,
      authConfig: { passwordAuth: "Enabled", activeDirectoryAuth: "Disabled" },
      network: {
        delegatedSubnetResourceId: databaseSubnet.id,
        privateDnsZoneArmResourceId: databaseZone.id,
        publicNetworkAccess: "Disabled",
      },
    },
    { dependsOn: [databaseZoneLink] },
  );
  const litellmDatabase = new azure.dbforpostgresql.Database("litellm", {
    resourceGroupName: cfg.resourceGroupName,
    serverName: database.name,
    databaseName: DATABASE,
  });
  // Without sslrootcert, LiteLLM takes its migration lock over a connection that checks no certificate, whatever
  // sslmode says.
  const databaseUrl = pulumi.interpolate`postgresql://${DATABASE_ADMIN}:${databasePassword}@${database.fullyQualifiedDomainName}:5432/${DATABASE}?sslmode=verify-full&sslrootcert=${SYSTEM_CA_BUNDLE}`;

  const foundry = new azure.cognitiveservices.Account("foundry", {
    ...common,
    location: FOUNDRY_LOCATION,
    accountName: n.foundry,
    kind: "AIServices",
    sku: { name: "S0" },
    properties: { customSubDomainName: n.foundry, disableLocalAuth: true, publicNetworkAccess: "Enabled" },
  });
  // Azure refuses concurrent deployment writes on one account, so each waits for the one before it.
  const deployments: azure.cognitiveservices.Deployment[] = [];
  for (const model of FOUNDRY_MODELS) {
    deployments.push(
      new azure.cognitiveservices.Deployment(
        `model-${model.name}`,
        {
          resourceGroupName: cfg.resourceGroupName,
          accountName: foundry.name,
          deploymentName: model.name,
          sku: { name: "GlobalStandard", capacity: model.capacity },
          properties: { model: model.model, versionUpgradeOption: "NoAutoUpgrade" },
        },
        { dependsOn: deployments.slice(-1) },
      ),
    );
  }

  // The app's default host name, known before the app exists, for the hub's CNAME record.
  const appFqdn = pulumi.interpolate`${n.app}.${environment.defaultDomain}`;
  const adminFqdn = pulumi.interpolate`${n.admin}.${environment.defaultDomain}`;
  const base = { registry, environment, database, foundry, appFqdn, adminFqdn };
  if (gateDigest === undefined) return { ...base, app: undefined, certificate: undefined, admin: undefined };

  const masterKey = pulumi.interpolate`sk-${secret("master-key")}`;
  // Protected: LiteLLM encrypts stored credentials with the salt key, and a new one makes them unreadable.
  const saltKey = pulumi.interpolate`sk-${secret("salt-key", { protect: true })}`;
  const gateKey = pulumi.interpolate`sk-${secret("gate-key")}`;
  const config = litellmConfig({
    foundry: { account: n.foundry, models: FOUNDRY_MODELS },
    keyedProviders: cfg.keyedProviders,
    budget: cfg.endUserBudget,
    tracing: cfg.tracing !== undefined,
  });
  const litellmUrl = `http://localhost:${LITELLM_PORT}`;

  const domain = cfg.customDomain;
  const certificate = domain === undefined ? undefined : managedCertificate("domain", common, environment, domain.host);
  const boundCert = domain?.bound && certificate ? certificate(undefined) : undefined;
  const { admin, tracing } = cfg;
  const uiPassword = admin === undefined ? undefined : secret("ui-password");
  const adminUrl =
    admin === undefined
      ? undefined
      : admin.domain?.bound
        ? pulumi.output(`https://${admin.domain.host}`)
        : pulumi.interpolate`https://${adminFqdn}`;

  const gateImage = pulumi.interpolate`${registry.loginServer}/${GATE_REPOSITORY}@${gateDigest}`;
  const app = new azure.app.ContainerApp(
    "api",
    {
      ...common,
      containerAppName: n.app,
      environmentId: environment.id,
      workloadProfileName: "Consumption",
      identity: { type: "UserAssigned", userAssignedIdentities: [cfg.pullIdentityId, cfg.appIdentityId] },
      configuration: {
        activeRevisionsMode: "Single",
        // The gate's port is the only one published. LiteLLM is reached over the replica's loopback interface.
        ingress: {
          external: true,
          allowInsecure: false,
          targetPort: GATE_PORT,
          transport: "auto",
          ...customDomains(domain, boundCert),
          // LiteLLM's port, inside the environment only, for the admin app. Plain TCP: it never leaves the
          // environment, and every LiteLLM route on it still needs a key or the UI login.
          ...(admin === undefined
            ? {}
            : { additionalPortMappings: [{ external: false, targetPort: LITELLM_PORT, exposedPort: LITELLM_PORT }] }),
        },
        registries: [{ server: registry.loginServer, identity: cfg.pullIdentityId }],
        secrets: [
          { name: "litellm-master-key", value: masterKey },
          { name: "litellm-salt-key", value: saltKey },
          { name: "gate-key", value: gateKey },
          { name: "database-url", value: databaseUrl },
          // Not a secret: Container Apps mounts files from secrets only.
          { name: "litellm-config", value: JSON.stringify(config, null, 2) },
          ...(tracing === undefined
            ? []
            : [
                { name: "litellm-trace-export", value: TRACE_EXPORT },
                { name: "otlp-headers", value: pulumi.secret(tracing.headers) },
              ]),
          { name: "litellm-key-policy", value: KEY_POLICY },
          ...cfg.keyedProviders.map((provider) => ({ name: provider.secret, value: pulumi.secret(provider.key) })),
          ...(uiPassword === undefined ? [] : [{ name: "ui-password", value: uiPassword }]),
        ],
      },
      template: {
        volumes: [
          {
            name: "config",
            storageType: "Secret",
            secrets: [
              { secretRef: "litellm-config", path: "config.yaml" },
              ...(tracing === undefined ? [] : [{ secretRef: "litellm-trace-export", path: "trace_export.py" }]),
              { secretRef: "litellm-key-policy", path: "key_policy.py" },
            ],
          },
        ],
        containers: [
          {
            name: "gate",
            image: gateImage,
            resources: { cpu: 0.25, memory: "0.5Gi" },
            env: [
              { name: "PORT", value: String(GATE_PORT) },
              { name: "CLERK_ISSUER", value: cfg.clerkIssuer },
              { name: "RESOURCE_URL", value: cfg.resourceUrl },
              { name: "LITELLM_URL", value: litellmUrl },
              { name: "LITELLM_KEY", secretRef: "gate-key" },
              { name: "MASTER_KEY_SHA256", value: sha256(masterKey) },
            ],
            // The gate reports ready once LiteLLM answers the gate's key, which the bootstrap container creates.
            probes: [
              {
                type: "Startup",
                httpGet: { path: "/healthz", port: GATE_PORT },
                periodSeconds: 5,
                failureThreshold: 60,
              },
              { type: "Readiness", httpGet: { path: "/healthz", port: GATE_PORT }, periodSeconds: 10 },
              { type: "Liveness", tcpSocket: { port: GATE_PORT }, periodSeconds: 30 },
            ],
          },
          {
            // The only container with the master key. It exposes no port, and converges the end-user budget and the
            // gate's key on start and every few minutes, as LiteLLM's config file can declare neither.
            name: "bootstrap",
            image: gateImage,
            command: ["node", "dist/main.js", "bootstrap"],
            resources: { cpu: 0.25, memory: "0.5Gi" },
            env: [
              { name: "LITELLM_URL", value: litellmUrl },
              { name: "LITELLM_KEY", secretRef: "gate-key" },
              { name: "LITELLM_MASTER_KEY", secretRef: "litellm-master-key" },
              { name: "END_USER_BUDGET_ID", value: cfg.endUserBudget.id },
              { name: "END_USER_BUDGET_USD", value: String(cfg.endUserBudget.maxBudgetUsd) },
              { name: "END_USER_BUDGET_DURATION", value: cfg.endUserBudget.duration },
              { name: "END_USER_RPM", value: String(cfg.endUserBudget.rpm) },
              { name: "GATE_KEY_BUDGET_USD", value: String(cfg.gateKey.maxBudgetUsd) },
              { name: "GATE_KEY_BUDGET_DURATION", value: cfg.gateKey.duration },
              { name: "GATE_KEY_MODELS", value: modelNames(config).join(",") },
            ],
          },
          {
            name: "litellm",
            image: LITELLM_IMAGE,
            args: ["--config", `${CONFIG_DIR}/config.yaml`],
            resources: { cpu: 1, memory: "2Gi" },
            volumeMounts: [{ volumeName: "config", mountPath: CONFIG_DIR }],
            env: [
              { name: "LITELLM_MASTER_KEY", secretRef: "litellm-master-key" },
              { name: "LITELLM_SALT_KEY", secretRef: "litellm-salt-key" },
              { name: "DATABASE_URL", secretRef: "database-url" },
              // Selects the hub's app identity for Foundry calls: the replica carries the pull identity too.
              { name: "AZURE_CLIENT_ID", value: cfg.appIdentityClientId },
              { name: "NO_DOCS", value: "True" },
              ...(tracing === undefined
                ? []
                : [
                    ...Object.entries(tracingEnv(tracing.endpoint, cfg.env)).map(([name, value]) => ({ name, value })),
                    { name: "OTEL_EXPORTER_OTLP_HEADERS", secretRef: "otlp-headers" },
                  ]),
              // Read by key_policy.py.
              { name: "GATE_KEY_SHA256", value: sha256(gateKey) },
              { name: "MINTED_KEY_DEFAULT_BUDGET_USD", value: String(cfg.mintedKeys.defaultBudgetUsd) },
              { name: "MINTED_KEY_MAX_BUDGET_USD", value: String(cfg.mintedKeys.maxBudgetUsd) },
              { name: "MINTED_KEY_MAX_DAYS", value: String(cfg.mintedKeys.maxDays) },
              // The UI is reached only through the admin app; the gate forwards none of its routes.
              ...(admin === undefined || uiPassword === undefined || adminUrl === undefined
                ? [{ name: "DISABLE_ADMIN_UI", value: "True" }]
                : [
                    { name: "UI_USERNAME", value: "admin" },
                    { name: "UI_PASSWORD", secretRef: "ui-password" },
                    { name: "PROXY_BASE_URL", value: adminUrl },
                  ]),
              ...cfg.keyedProviders.map((provider) => ({ name: provider.env, secretRef: provider.secret })),
            ],
            probes: [
              {
                type: "Startup",
                httpGet: { path: "/health/liveliness", port: LITELLM_PORT },
                periodSeconds: 5,
                failureThreshold: 60,
              },
              { type: "Readiness", httpGet: { path: "/health/readiness", port: LITELLM_PORT }, periodSeconds: 10 },
              { type: "Liveness", httpGet: { path: "/health/liveliness", port: LITELLM_PORT }, periodSeconds: 30 },
            ],
          },
        ],
        // One replica at most: LiteLLM counts rate limits in memory, so a second replica would double each user's.
        scale: { minReplicas: cfg.minReplicas, maxReplicas: 1 },
      },
    },
    { dependsOn: [litellmDatabase, ...deployments] },
  );

  const addedCert = certificate && !domain?.bound ? certificate(app) : undefined;
  const served = { ...base, app, certificate: boundCert ?? addedCert };
  if (admin === undefined) return { ...served, admin: undefined };

  const expected = { tenantId: admin.tenantId, signInClientId: admin.signInClientId };
  const planned = authSpec(expected);
  const decision = adminGate({ planned, live: liveAdminAuth, expected });
  if (!decision.forward)
    pulumi.log.warn(`the admin proxy forwards nothing until its auth config is live: ${decision.reasons.join("; ")}`);
  const adminDomain = admin.domain;
  const adminCertificate =
    adminDomain === undefined ? undefined : managedCertificate("admin-domain", common, environment, adminDomain.host);
  const adminBoundCert = adminDomain?.bound && adminCertificate ? adminCertificate(undefined) : undefined;

  const adminApp = new azure.app.ContainerApp(
    "admin",
    {
      ...common,
      containerAppName: n.admin,
      environmentId: environment.id,
      workloadProfileName: "Consumption",
      identity: { type: "UserAssigned", userAssignedIdentities: [cfg.pullIdentityId, cfg.appIdentityId] },
      configuration: {
        activeRevisionsMode: "Single",
        ingress: {
          external: true,
          allowInsecure: false,
          targetPort: GATE_PORT,
          transport: "auto",
          ...customDomains(adminDomain, adminBoundCert),
        },
        registries: [{ server: registry.loginServer, identity: cfg.pullIdentityId }],
        // Easy Auth reads the app identity's client ID from this secret and signs in with its federated credential.
        secrets: [{ name: FIC_SECRET, value: cfg.appIdentityClientId }],
      },
      template: {
        containers: [
          {
            name: "admin",
            image: gateImage,
            command: ["node", "dist/main.js", "admin"],
            resources: { cpu: 0.25, memory: "0.5Gi" },
            env: [
              { name: "PORT", value: String(GATE_PORT) },
              { name: "ADMIN_GROUP_ID", value: admin.groupId },
              // The public ingress starts LiteLLM's app from zero; its internal port cannot.
              { name: "WAKE_URL", value: pulumi.interpolate`https://${appFqdn}/healthz` },
              ...(decision.forward ? [{ name: "LITELLM_URL", value: `http://${n.app}:${LITELLM_PORT}` }] : []),
            ],
            probes: [
              { type: "Readiness", httpGet: { path: "/healthz", port: GATE_PORT }, periodSeconds: 10 },
              { type: "Liveness", tcpSocket: { port: GATE_PORT }, periodSeconds: 30 },
            ],
          },
        ],
        scale: { minReplicas: 0, maxReplicas: 1 },
      },
    },
    { dependsOn: [app] },
  );
  const adminAddedCert = adminCertificate && !adminDomain?.bound ? adminCertificate(adminApp) : undefined;

  // Protected, so Pulumi refuses to delete or replace it: the proxy would otherwise forward without sign-in in front
  // of it for as long as the replacement takes.
  const adminAuth = new azure.app.ContainerAppsAuthConfig(
    "admin-auth",
    {
      resourceGroupName: cfg.resourceGroupName,
      containerAppName: adminApp.name,
      authConfigName: "current",
      ...planned,
    },
    { protect: true, deleteBeforeReplace: false },
  );

  return {
    ...served,
    admin: {
      app: adminApp,
      auth: adminAuth,
      certificate: adminBoundCert ?? adminAddedCert,
      url: adminUrl,
      forwarding: decision.forward,
    },
  };
}
