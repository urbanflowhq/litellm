import { createHash } from "node:crypto";
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../clerk-gate/src/config.ts";
import { type AuthSpec, authSpec, FIC_SECRET } from "./admin-auth.ts";
import { LITELLM_IMAGE } from "./image.ts";
import { createLitellm, GATE_PORT, LITELLM_PORT, type LitellmConfig } from "./litellm.ts";
import { FOUNDRY_MODELS, KEYED_PROVIDERS } from "./models.ts";

type Registered = { type: string; name: string; inputs: Record<string, unknown>; protect: boolean };
let registered: Registered[] = [];
const protectedNames = new Set<string>();
let inFlight = 0;

beforeAll(async () => {
  await pulumi.runtime.setMocks(
    {
      newResource: (args) => {
        registered.push({ type: args.type, name: args.name, inputs: args.inputs, protect: false });
        const state: Record<string, unknown> = { ...args.inputs };
        if (args.type === "azure-native:containerregistry:Registry") state.loginServer = "uflitellmnonprod.azurecr.io";
        if (args.type === "azure-native:dbforpostgresql:Server") {
          state.name = args.inputs.serverName;
          state.fullyQualifiedDomainName = "uf-litellm-nonprod-jp-pg.postgres.database.azure.com";
        }
        if (args.type === "azure-native:cognitiveservices:Account") state.name = args.inputs.accountName;
        if (args.type === "azure-native:network:VirtualNetwork") state.name = args.inputs.virtualNetworkName;
        if (args.type === "azure-native:privatedns:PrivateZone") state.name = args.inputs.privateZoneName;
        if (args.type === "azure-native:app:ManagedEnvironment") {
          state.name = args.inputs.environmentName;
          state.defaultDomain = "proud-sea-1234.japaneast.azurecontainerapps.io";
        }
        if (args.type === "random:index/randomPassword:RandomPassword") state.result = `generated-${args.name}`;
        return { id: `${args.name}-id`, state };
      },
      call: (args) => {
        if (args.token === "azure-native:operationalinsights:getSharedKeys")
          return { primarySharedKey: "workspace-key" };
        throw new Error(`unmocked call ${args.token}`);
      },
    },
    "litellm",
    "nonprod",
    false,
  );
  // The mock callback is not given resource options; read the one the salt key's safety rests on from the request.
  // The wrapper also counts registrations in flight, so a test can wait for a program to finish registering.
  const monitor = pulumi.runtime.getMonitor() as unknown as {
    registerResource: (req: { getName(): string; getProtect(): boolean | undefined }, cb: unknown) => Promise<void>;
  };
  const register = monitor.registerResource.bind(monitor);
  monitor.registerResource = (req, cb) => {
    if (req.getProtect()) protectedNames.add(req.getName());
    inFlight += 1;
    return register(req, cb).finally(() => {
      inFlight -= 1;
    });
  };
});

beforeEach(() => {
  registered = [];
  protectedNames.clear();
});

const IDS =
  "/subscriptions/ac3f1bda-582b-44ff-b4a6-bb87bf04bbb1/resourcegroups/uf-identities/providers/Microsoft.ManagedIdentity/userAssignedIdentities";
const APP_IDENTITY_CLIENT_ID = "12121212-3434-4565-8787-909090909090";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const cfg: LitellmConfig = {
  env: "nonprod",
  resourceGroupName: "uf-litellm-nonprod",
  owner: "developers",
  costCenter: "product",
  pullIdentityId: `${IDS}/uf-litellm-nonprod-pull`,
  appIdentityId: `${IDS}/uf-litellm-nonprod-app`,
  appIdentityClientId: APP_IDENTITY_CLIENT_ID,
  clerkIssuer: "https://clerk.urbanflow.example",
  resourceUrl: "https://litellm.urbanflow.example",
  endUserBudget: { id: "clerk-end-user", maxBudgetUsd: 5, duration: "30d", rpm: 30 },
  mintedKeys: { defaultBudgetUsd: 50, maxBudgetUsd: 200, maxDays: 365 },
  gateKey: { maxBudgetUsd: 100, duration: "30d" },
  keyedProviders: [],
  minReplicas: 0,
};

// How the mock monitor hands over an input that was marked secret.
const SECRET_SIG = "4dabf18193072939515e22adb298388d";
function unwrap(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrap);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  if (SECRET_SIG in record) return unwrap(record.value);
  return Object.fromEntries(Object.entries(record).map(([key, inner]) => [key, unwrap(inner)]));
}

/** Every output in a resource's inputs, resolved, with secrets unwrapped. */
const resolve = <T>(value: unknown): Promise<T> =>
  new Promise((done) => pulumi.unsecret(pulumi.output(value)).apply((plain) => done(unwrap(plain) as T)));

async function deploy(
  overrides: Partial<LitellmConfig> = {},
  gate: { digest: string | undefined; liveAdminAuth?: AuthSpec } = { digest: DIGEST },
) {
  registered = [];
  createLitellm({ ...cfg, ...overrides }, gate.digest, gate.liveAdminAuth);
  // Registration is asynchronous, and a resource registers only once the ones it depends on have.
  do await new Promise((tick) => setTimeout(tick, 5));
  while (inFlight > 0);
  const only = (type: string) => {
    const matches = registered.filter((resource) => resource.type === type);
    expect(matches, type).toHaveLength(1);
    return (matches[0] as Registered).inputs;
  };
  return { all: registered, only };
}

type Env = { name: string; value?: string; secretRef?: string };
type Container = {
  name: string;
  image: string;
  args?: string[];
  command?: string[];
  probes?: unknown[];
  env: Env[];
  volumeMounts?: { volumeName: string; mountPath: string }[];
};
type App = {
  identity: { userAssignedIdentities: string[] };
  configuration: {
    ingress: Record<string, unknown> & { customDomains?: Record<string, unknown>[] };
    registries: { server: string; identity: string }[];
    secrets: { name: string; value: string }[];
  };
  template: {
    containers: Container[];
    volumes: { name: string; secrets: { secretRef: string; path: string }[] }[];
    scale: { minReplicas: number; maxReplicas: number };
  };
};
const appOf = (deployed: Awaited<ReturnType<typeof deploy>>) =>
  resolve<App>(deployed.only("azure-native:app:ContainerApp"));
const app = async (overrides: Partial<LitellmConfig> = {}) => appOf(await deploy(overrides));
const container = (resolved: App, name: string) => {
  const found = resolved.template.containers.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no container ${name}`);
  return found;
};
const secretValue = (resolved: App, name: string) =>
  resolved.configuration.secrets.find((entry) => entry.name === name)?.value;
/** A container's environment as the process sees it, with each secret reference replaced by the secret. */
const processEnv = (resolved: App, name: string) =>
  Object.fromEntries(
    container(resolved, name).env.map((entry) => [
      entry.name,
      entry.secretRef === undefined ? entry.value : secretValue(resolved, entry.secretRef),
    ]),
  );

describe("what the internet can reach", () => {
  it("is the gate's port over HTTPS, and no port of LiteLLM", async () => {
    const { configuration } = await app();
    expect(configuration.ingress).toEqual({
      external: true,
      allowInsecure: false,
      targetPort: GATE_PORT,
      transport: "auto",
    });
    expect(GATE_PORT).not.toBe(LITELLM_PORT);
  });
});

describe("the three containers", () => {
  it("run the pushed gate image by digest, for the gate and the bootstrap, and the pinned LiteLLM release", async () => {
    const resolved = await app();
    expect(resolved.template.containers.map((each) => each.name).sort()).toEqual(["bootstrap", "gate", "litellm"]);
    expect(container(resolved, "gate").image).toBe(`uflitellmnonprod.azurecr.io/clerk-gate@${DIGEST}`);
    expect(container(resolved, "bootstrap").image).toBe(`uflitellmnonprod.azurecr.io/clerk-gate@${DIGEST}`);
    expect(container(resolved, "bootstrap").command).toEqual(["node", "dist/main.js", "bootstrap"]);
    expect(container(resolved, "litellm").image).toBe(LITELLM_IMAGE);
    expect(LITELLM_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("pull with the hub's pull identity and call Azure as the hub's app identity", async () => {
    const resolved = await app();
    expect(resolved.identity.userAssignedIdentities).toEqual([cfg.pullIdentityId, cfg.appIdentityId]);
    expect(resolved.configuration.registries).toEqual([
      { server: "uflitellmnonprod.azurecr.io", identity: cfg.pullIdentityId },
    ]);
    expect(container(resolved, "litellm").env).toContainEqual({
      name: "AZURE_CLIENT_ID",
      value: APP_IDENTITY_CLIENT_ID,
    });
  });

  it("give the gate an environment it starts with: the Clerk issuer, the resource, and LiteLLM's loopback address", async () => {
    const gate = parseConfig("gate", processEnv(await app(), "gate"));
    expect(gate).toMatchObject({
      issuer: "https://clerk.urbanflow.example",
      resourceUrl: "https://litellm.urbanflow.example",
      upstream: `http://localhost:${LITELLM_PORT}`,
      upstreamKey: "sk-generated-gate-key",
      port: GATE_PORT,
    });
  });

  it("keep the master key out of the internet-facing gate and give it to LiteLLM and the bootstrap only", async () => {
    const resolved = await app();
    const holders = resolved.template.containers
      .filter((each) => Object.values(processEnv(resolved, each.name)).includes("sk-generated-master-key"))
      .map((each) => each.name);
    expect(holders.sort()).toEqual(["bootstrap", "litellm"]);
    const hash = createHash("sha256").update("sk-generated-master-key").digest("hex");
    expect(parseConfig("gate", processEnv(resolved, "gate")).masterKeyHash).toBe(hash);
  });

  it("give LiteLLM the minted-key limits and the hash of the one key they leave alone", async () => {
    const resolved = await app();
    expect(processEnv(resolved, "litellm")).toMatchObject({
      GATE_KEY_SHA256: createHash("sha256").update("sk-generated-gate-key").digest("hex"),
      MINTED_KEY_DEFAULT_BUDGET_USD: "50",
      MINTED_KEY_MAX_BUDGET_USD: "200",
      MINTED_KEY_MAX_DAYS: "365",
    });
    expect(secretValue(resolved, "litellm-key-policy")).toContain("async def enforce_limits");
  });

  it("give the bootstrap the gate's key, the end-user budget, and a ceiling over exactly the configured models", async () => {
    const resolved = await app();
    const bootstrap = parseConfig("bootstrap", processEnv(resolved, "bootstrap"));
    const served = JSON.parse(secretValue(resolved, "litellm-config") ?? "").model_list.map(
      (entry: { model_name: string }) => entry.model_name,
    );
    expect(bootstrap).toMatchObject({
      upstream: `http://localhost:${LITELLM_PORT}`,
      upstreamKey: "sk-generated-gate-key",
      masterKey: "sk-generated-master-key",
      budget: cfg.endUserBudget,
      gateKey: { maxBudgetUsd: 100, duration: "30d" },
    });
    expect([...bootstrap.gateKey.models].sort()).toEqual([...served].sort());
    expect(served.length).toBeGreaterThan(0);
  });

  it("expose no port of the bootstrap: it has no probe and the ingress targets the gate", async () => {
    const resolved = await app();
    expect(container(resolved, "bootstrap").probes).toBeUndefined();
    expect(resolved.configuration.ingress.targetPort).toBe(GATE_PORT);
  });

  it("take every generated secret by reference, never as a plain environment value", async () => {
    const resolved = await app();
    const plain = resolved.template.containers.flatMap((each) => each.env.map((entry) => entry.value ?? ""));
    expect(plain.filter((value) => value.includes("generated-"))).toEqual([]);
    const references = resolved.template.containers.flatMap((each) => each.env.flatMap((e) => e.secretRef ?? []));
    const declared = resolved.configuration.secrets.map((entry) => entry.name);
    expect(references.filter((name) => !declared.includes(name))).toEqual([]);
  });

  it("scale to zero and never past one replica", async () => {
    expect((await app()).template.scale).toEqual({ minReplicas: 0, maxReplicas: 1 });
  });
});

describe("the custom domain", () => {
  const host = "litellm.urbanflow.example";

  it("is absent from the app when none is configured", async () => {
    const deployed = await deploy();
    expect((await appOf(deployed)).configuration.ingress.customDomains).toBeUndefined();
    expect(deployed.all.map((resource) => resource.type)).not.toContain("azure-native:app:ManagedCertificate");
  });

  it("is added unbound first with a managed certificate, then bound to that certificate", async () => {
    let deployed = await deploy({ customDomain: { host, bound: false } });
    expect((await appOf(deployed)).configuration.ingress.customDomains).toEqual([
      { name: host, bindingType: "Disabled" },
    ]);
    expect(await resolve(deployed.only("azure-native:app:ManagedCertificate"))).toMatchObject({
      managedCertificateName: "litellm-urbanflow-example",
      properties: { subjectName: host, domainControlValidation: "CNAME" },
    });
    deployed = await deploy({ customDomain: { host, bound: true } });
    expect((await appOf(deployed)).configuration.ingress.customDomains).toEqual([
      { name: host, bindingType: "SniEnabled", certificateId: "domain-id" },
    ]);
  });

  it("has its CNAME target before the app exists, for the hub's DNS record", async () => {
    const result = createLitellm({ ...cfg, customDomain: { host, bound: false } }, undefined);
    expect(result.app).toBeUndefined();
    expect(await resolve(result.appFqdn)).toBe(
      "uf-litellm-nonprod-jp-api.proud-sea-1234.japaneast.azurecontainerapps.io",
    );
  });
});

describe("LiteLLM's config file", () => {
  type Config = {
    model_list: { model_name: string; litellm_params: Record<string, string> }[];
    litellm_settings: Record<string, unknown>;
    general_settings: Record<string, unknown>;
  };
  const config = async (overrides: Partial<LitellmConfig> = {}) => {
    const deployed = await deploy(overrides);
    const resolved = await appOf(deployed);
    return { ...deployed, resolved, config: JSON.parse(secretValue(resolved, "litellm-config") ?? "") as Config };
  };

  it("is mounted where the container's --config argument points", async () => {
    const { resolved } = await config();
    const litellm = container(resolved, "litellm");
    const mount = litellm.volumeMounts?.[0];
    const volume = resolved.template.volumes.find((each) => each.name === mount?.volumeName);
    expect(volume?.secrets).toEqual([
      { secretRef: "litellm-config", path: "config.yaml" },
      { secretRef: "litellm-key-policy", path: "key_policy.py" },
    ]);
    expect(litellm.args).toEqual(["--config", `${mount?.mountPath}/config.yaml`]);
  });

  it("sends traces only through the redacting exporter, mounted beside the config", async () => {
    const headers = "Authorization=Basic%20abc";
    const { resolved, config: parsed } = await config({ tracing: { endpoint: "https://otlp.example", headers } });
    expect(parsed.litellm_settings.callbacks).toEqual(["trace_export.loaded", "otel"]);
    const volume = resolved.template.volumes.find((each) => each.name === "config");
    expect(volume?.secrets).toContainEqual({ secretRef: "litellm-trace-export", path: "trace_export.py" });
    const env = processEnv(resolved, "litellm");
    expect(env).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example",
      OTEL_ENVIRONMENT_NAME: "nonprod",
    });
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe(headers);
    expect(secretValue(resolved, "litellm-trace-export")).toContain(`KIND = "${env.OTEL_EXPORTER}"`);
    expect(container(resolved, "litellm").env).toContainEqual({
      name: "OTEL_EXPORTER_OTLP_HEADERS",
      secretRef: "otlp-headers",
    });
  });

  it("sends no traces when none are configured", async () => {
    const { resolved, config: parsed } = await config();
    expect(parsed.litellm_settings.callbacks).toBeUndefined();
    expect(Object.keys(processEnv(resolved, "litellm")).filter((name) => name.includes("OTEL"))).toEqual([]);
  });

  it("routes each Foundry model to the deployment of the same name, with no key", async () => {
    const { config: parsed, all } = await config();
    const deployments = await Promise.all(
      all
        .filter((resource) => resource.type === "azure-native:cognitiveservices:Deployment")
        .map((resource) => resolve<{ deploymentName: string; accountName: string }>(resource.inputs)),
    );
    expect(deployments.map((deployment) => deployment.deploymentName).sort()).toEqual(
      FOUNDRY_MODELS.map((model) => model.name).sort(),
    );
    for (const model of FOUNDRY_MODELS) {
      const entry = parsed.model_list.find((candidate) => candidate.model_name === model.name);
      expect(entry?.litellm_params.model).toBe(`${model.provider}/${model.name}`);
      expect(entry?.litellm_params.api_base).toMatch(/^https:\/\/uf-litellm-nonprod-ai\.[a-z.]+\.azure\.com$/);
      expect(entry?.litellm_params.api_key).toBeUndefined();
    }
    expect(parsed.litellm_settings.enable_azure_ad_token_refresh).toBe(true);
  });

  it("holds every end user to the budget the bootstrap creates", async () => {
    const { resolved, config: parsed } = await config();
    const bootstrap = parseConfig("bootstrap", processEnv(resolved, "bootstrap"));
    expect(parsed.litellm_settings.max_end_user_budget_id).toBe(bootstrap.budget.id);
  });

  it("refuses unpriced models and admits nothing against a balance it cannot read", async () => {
    const { config: parsed } = await config();
    expect(parsed.litellm_settings.block_requests_for_models_without_pricing).toBe(true);
    expect(parsed.general_settings.fail_closed_budget_enforcement).toBe(true);
  });

  it("names every model explicitly, as the provider's model of the same name, with no wildcard", async () => {
    const anthropic = KEYED_PROVIDERS[0] as (typeof KEYED_PROVIDERS)[number];
    const { config: parsed } = await config({ keyedProviders: [{ ...anthropic, key: "provider-key-value" }] });
    for (const entry of parsed.model_list) {
      expect(entry.model_name).not.toContain("*");
      expect(entry.litellm_params.model?.split("/").slice(1).join("/")).toBe(entry.model_name);
    }
  });

  it("registers both image models with their provider and grants the gate key access", async () => {
    const keyedProviders = KEYED_PROVIDERS.filter(
      (provider) => provider.name === "openai" || provider.name === "gemini",
    ).map((provider) => ({ ...provider, key: "provider-key-value" }));
    const { config: parsed, resolved } = await config({ keyedProviders });
    const bootstrap = parseConfig("bootstrap", processEnv(resolved, "bootstrap"));
    for (const [model, provider, env] of [
      ["gpt-image-2", "openai", "OPENAI_API_KEY"],
      ["gemini-nano-banana-2.1", "gemini", "GEMINI_API_KEY"],
    ]) {
      expect(parsed.model_list).toContainEqual({
        model_name: model,
        litellm_params: { model: `${provider}/${model}`, api_key: `os.environ/${env}` },
        model_info: { mode: "image_generation" },
      });
      expect(bootstrap.gateKey.models).toContain(model);
    }
  });

  it("contains no secret value", async () => {
    const { resolved } = await config({
      keyedProviders: [{ ...(KEYED_PROVIDERS[0] as (typeof KEYED_PROVIDERS)[number]), key: "provider-key-value" }],
    });
    const text = secretValue(resolved, "litellm-config") ?? "";
    expect(text).not.toContain("generated-");
    expect(text).not.toContain("provider-key-value");
  });

  it("offers a keyed provider's listed models only when the provider is configured with its key", async () => {
    const anthropic = KEYED_PROVIDERS.find((provider) => provider.name === "anthropic");
    if (anthropic === undefined) throw new Error("no anthropic provider");
    const without = await config();
    expect(without.config.model_list.map((entry) => entry.model_name)).toEqual(FOUNDRY_MODELS.map((m) => m.name));
    expect(container(without.resolved, "litellm").env.map((entry) => entry.name)).not.toContain(anthropic.env);

    const withKey = await config({ keyedProviders: [{ ...anthropic, key: "provider-key-value" }] });
    for (const model of anthropic.models)
      expect(withKey.config.model_list).toContainEqual({
        model_name: model,
        litellm_params: { model: `anthropic/${model}`, api_key: `os.environ/${anthropic.env}` },
      });
    expect(processEnv(withKey.resolved, "litellm")[anthropic.env]).toBe("provider-key-value");
    const bootstrap = parseConfig("bootstrap", processEnv(withKey.resolved, "bootstrap"));
    expect(bootstrap.gateKey.models).toEqual(expect.arrayContaining([...anthropic.models]));
  });
});

// Requirements from https://learn.microsoft.com/en-us/azure/container-apps/custom-virtual-networks (updated
// 2026-05-19) and https://learn.microsoft.com/en-us/azure/postgresql/network/concepts-networking-private (updated
// 2026-09-06).
const CONTAINER_APPS_RESERVED = [
  "169.254.0.0/16",
  "172.30.0.0/16",
  "172.31.0.0/16",
  "192.0.2.0/24",
  "100.100.0.0/17",
  "100.100.128.0/19",
  "100.100.160.0/19",
  "100.100.192.0/19",
];
const range = (cidr: string) => {
  const [address = "", bits = ""] = cidr.split("/");
  const start = address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
  return { start, end: start + 2 ** (32 - Number(bits)) - 1, bits: Number(bits) };
};
const overlaps = (a: string, b: string) => range(a).start <= range(b).end && range(b).start <= range(a).end;
const within = (inner: string, outer: string) =>
  range(outer).start <= range(inner).start && range(inner).end <= range(outer).end;

describe("the private network", () => {
  type Subnet = { virtualNetworkName: string; addressPrefix: string; delegations: { serviceName: string }[] };
  const network = async () => {
    const deployed = await deploy();
    const subnets = deployed.all.filter((resource) => resource.type === "azure-native:network:Subnet");
    const delegatedTo = async (service: string) => {
      const resolved = await Promise.all(
        subnets.map(async (resource) => ({ id: `${resource.name}-id`, ...(await resolve<Subnet>(resource.inputs)) })),
      );
      const matches = resolved.filter((subnet) => subnet.delegations.some((each) => each.serviceName === service));
      expect(matches, service).toHaveLength(1);
      return matches[0] as (typeof matches)[number];
    };
    const vnet = await resolve<{
      virtualNetworkName: string;
      location: string;
      addressSpace: { addressPrefixes: string[] };
    }>(deployed.only("azure-native:network:VirtualNetwork"));
    return { ...deployed, vnet, delegatedTo };
  };

  it("puts Postgres in its own delegated subnet with no public endpoint and no firewall rule", async () => {
    const { only, all, delegatedTo, vnet } = await network();
    const subnet = await delegatedTo("Microsoft.DBforPostgreSQL/flexibleServers");
    expect(subnet.virtualNetworkName).toBe(vnet.virtualNetworkName);
    const server = await resolve<{ location: string; network: Record<string, string> }>(
      only("azure-native:dbforpostgresql:Server"),
    );
    expect(server.network).toEqual({
      delegatedSubnetResourceId: subnet.id,
      privateDnsZoneArmResourceId: "database-zone-id",
      publicNetworkAccess: "Disabled",
    });
    expect(all.map((resource) => resource.type)).not.toContain("azure-native:dbforpostgresql:FirewallRule");
    expect(server.location).toBe(vnet.location);
  });

  it("resolves the server's name to its private address inside the network", async () => {
    const { only } = await network();
    const zone = await resolve<{ privateZoneName: string }>(only("azure-native:privatedns:PrivateZone"));
    expect(zone.privateZoneName).toMatch(/\.private\.postgres\.database\.azure\.com$/);
    const link = await resolve<{ privateZoneName: string; virtualNetwork: { id: string } }>(
      only("azure-native:privatedns:VirtualNetworkLink"),
    );
    expect(link.privateZoneName).toBe(zone.privateZoneName);
    expect(link.virtualNetwork.id).toBe("network-id");
  });

  it("runs the app's environment in the network with workload profiles, keeping its ingress public", async () => {
    const { only, delegatedTo } = await network();
    const subnet = await delegatedTo("Microsoft.App/environments");
    const environment = await resolve<{
      location: string;
      vnetConfiguration: { infrastructureSubnetId: string; internal: boolean };
      workloadProfiles: { workloadProfileType: string }[];
    }>(only("azure-native:app:ManagedEnvironment"));
    expect(environment.vnetConfiguration).toEqual({ infrastructureSubnetId: subnet.id, internal: false });
    expect(environment.workloadProfiles.map((profile) => profile.workloadProfileType)).toContain("Consumption");
    expect((await app()).configuration.ingress.external).toBe(true);
  });

  it("sizes each subnet to Azure's minimum or larger, inside the network, apart from each other and reserved ranges", async () => {
    const { vnet, delegatedTo } = await network();
    const environment = await delegatedTo("Microsoft.App/environments");
    const database = await delegatedTo("Microsoft.DBforPostgreSQL/flexibleServers");
    expect(range(environment.addressPrefix).bits).toBeLessThanOrEqual(27);
    expect(range(database.addressPrefix).bits).toBeLessThanOrEqual(28);
    const [space = ""] = vnet.addressSpace.addressPrefixes;
    for (const subnet of [environment, database]) expect(within(subnet.addressPrefix, space)).toBe(true);
    expect(overlaps(environment.addressPrefix, database.addressPrefix)).toBe(false);
    expect(CONTAINER_APPS_RESERVED.filter((reserved) => overlaps(space, reserved))).toEqual([]);
  });
});

describe("the resources around the app", () => {
  it("keep local credentials off, as the hub's deny policies require", async () => {
    const { only } = await deploy();
    expect(only("azure-native:containerregistry:Registry").adminUserEnabled).toBe(false);
    const foundry = await resolve<{ kind: string; location: string; properties: Record<string, unknown> }>(
      only("azure-native:cognitiveservices:Account"),
    );
    expect(foundry.kind).toBe("AIServices");
    expect(foundry.properties.disableLocalAuth).toBe(true);
    expect(foundry.properties.customSubDomainName).toBe("uf-litellm-nonprod-ai");
  });

  it("deploy every Foundry model as GlobalStandard", async () => {
    const { all } = await deploy();
    const skus = await Promise.all(
      all
        .filter((resource) => resource.type === "azure-native:cognitiveservices:Deployment")
        .map((resource) => resolve<{ sku: { name: string; capacity: number } }>(resource.inputs)),
    );
    expect(skus.map((each) => each.sku.name)).toEqual(FOUNDRY_MODELS.map(() => "GlobalStandard"));
  });

  it("run a burstable Postgres and hand LiteLLM a URL that verifies the server's certificate and host name", async () => {
    const deployed = await deploy();
    const server = await resolve<{ sku: unknown }>(deployed.only("azure-native:dbforpostgresql:Server"));
    expect(server.sku).toEqual({ name: "Standard_B1ms", tier: "Burstable" });
    expect(secretValue(await appOf(deployed), "database-url")).toBe(
      "postgresql://litellm:generated-database-password@uf-litellm-nonprod-jp-pg.postgres.database.azure.com:5432/litellm?sslmode=verify-full&sslrootcert=/etc/ssl/certs/ca-certificates.crt",
    );
  });

  it("protect the salt key from replacement", async () => {
    await deploy();
    expect([...protectedNames]).toEqual(["salt-key"]);
  });

  it("set up everything but the app until a gate image exists", async () => {
    const { all } = await deploy({}, { digest: undefined });
    const types = all.map((resource) => resource.type);
    expect(types).not.toContain("azure-native:app:ContainerApp");
    expect(types).toContain("azure-native:containerregistry:Registry");
    expect(types).toContain("azure-native:dbforpostgresql:Server");
  });
});

describe("the admin dashboard", () => {
  const TENANT = "903986ee-4650-4045-b737-0e2cc71ecc96";
  const SIGN_IN = "5a5a5a5a-1b1b-4c4c-8d8d-9e9e9e9e9e9e";
  const GROUP = "b67b6149-db58-4465-8bb6-46b2c221f445";
  const admin = { tenantId: TENANT, signInClientId: SIGN_IN, groupId: GROUP };
  const live = authSpec({ tenantId: TENANT, signInClientId: SIGN_IN });
  const apps = async (deployed: Awaited<ReturnType<typeof deploy>>) => {
    const found = deployed.all.filter((r) => r.type === "azure-native:app:ContainerApp");
    const byName = Object.fromEntries(
      await Promise.all(found.map(async (r) => [r.name, await resolve<App>(r.inputs)] as const)),
    );
    return { api: byName.api as App, admin: byName.admin as App | undefined };
  };

  it("is absent without admin config, and LiteLLM keeps its UI off and its port to itself", async () => {
    const { api, admin: adminApp } = await apps(await deploy());
    expect(adminApp).toBeUndefined();
    expect(api.configuration.ingress.additionalPortMappings).toBeUndefined();
    expect(processEnv(api, "litellm").DISABLE_ADMIN_UI).toBe("True");
  });

  it("opens LiteLLM's port inside the environment only, and turns on its UI behind a generated password", async () => {
    const { api } = await apps(await deploy({ admin }));
    expect(api.configuration.ingress.additionalPortMappings).toEqual([
      { external: false, targetPort: LITELLM_PORT, exposedPort: LITELLM_PORT },
    ]);
    const env = processEnv(api, "litellm");
    expect(env.DISABLE_ADMIN_UI).toBeUndefined();
    expect(env).toMatchObject({ UI_USERNAME: "admin", UI_PASSWORD: "generated-ui-password" });
    expect(container(api, "litellm").env.find((e) => e.name === "UI_PASSWORD")?.secretRef).toBe("ui-password");
    expect(env.PROXY_BASE_URL).toBe(
      "https://uf-litellm-nonprod-jp-admin.proud-sea-1234.japaneast.azurecontainerapps.io",
    );
  });

  it("signs every request in with the hub's sign-in app, and protects that config from replacement", async () => {
    const deployed = await deploy({ admin });
    const auth = await resolve<AuthSpec>(deployed.only("azure-native:app:ContainerAppsAuthConfig"));
    expect(auth).toMatchObject(live);
    expect(protectedNames).toContain("admin-auth");
    const { admin: adminApp } = await apps(deployed);
    expect(secretValue(adminApp as App, FIC_SECRET)).toBe(APP_IDENTITY_CLIENT_ID);
  });

  it("forwards nothing until a run finds the auth config live", async () => {
    const { admin: adminApp } = await apps(await deploy({ admin }));
    const env = processEnv(adminApp as App, "admin");
    expect(env.LITELLM_URL).toBeUndefined();
    expect(env).toMatchObject({ ADMIN_GROUP_ID: GROUP, PORT: String(GATE_PORT) });
    expect(env.LITELLM_MASTER_KEY).toBeUndefined();
  });

  it("forwards to LiteLLM's internal port once the auth config is live, and wakes LiteLLM through its public host", async () => {
    const { admin: adminApp } = await apps(await deploy({ admin }, { digest: DIGEST, liveAdminAuth: live }));
    const resolved = adminApp as App;
    expect(processEnv(resolved, "admin")).toMatchObject({
      LITELLM_URL: `http://uf-litellm-nonprod-jp-api:${LITELLM_PORT}`,
      WAKE_URL: "https://uf-litellm-nonprod-jp-api.proud-sea-1234.japaneast.azurecontainerapps.io/healthz",
    });
    expect(container(resolved, "admin").command).toEqual(["node", "dist/main.js", "admin"]);
    expect(resolved.configuration.ingress).toMatchObject({
      external: true,
      allowInsecure: false,
      targetPort: GATE_PORT,
    });
  });

  it("stays closed when the live config lets anyone through", async () => {
    const open = { ...live, globalValidation: { unauthenticatedClientAction: "AllowAnonymous" as const } };
    const { admin: adminApp } = await apps(await deploy({ admin }, { digest: DIGEST, liveAdminAuth: open }));
    expect(processEnv(adminApp as App, "admin").LITELLM_URL).toBeUndefined();
  });

  it("adds its custom domain unbound with a certificate, then binds it", async () => {
    const domain = { host: "litellm-admin.urbanflow.example", bound: false };
    const unbound = await deploy({ admin: { ...admin, domain } });
    expect((await apps(unbound)).admin?.configuration.ingress.customDomains).toEqual([
      { name: domain.host, bindingType: "Disabled" },
    ]);
    expect(unbound.all.filter((r) => r.type === "azure-native:app:ManagedCertificate").map((r) => r.name)).toEqual([
      "admin-domain",
    ]);
    const bound = await deploy({ admin: { ...admin, domain: { ...domain, bound: true } } });
    const { api, admin: adminApp } = await apps(bound);
    expect(adminApp?.configuration.ingress.customDomains).toEqual([
      { name: domain.host, bindingType: "SniEnabled", certificateId: "admin-domain-id" },
    ]);
    expect(processEnv(api, "litellm").PROXY_BASE_URL).toBe(`https://${domain.host}`);
  });
});
