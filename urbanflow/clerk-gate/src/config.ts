/** The budget row every end user without one of their own is held to. LiteLLM's config names it by ID. */
export type EndUserBudget = { id: string; maxBudgetUsd: number | "unlimited"; duration: string; rpm: number };

/** The ceiling on the gate's own key, which all end users' spend counts against together. */
export type GateKeyLimits = { maxBudgetUsd: number; duration: string; models: readonly string[] };

export type GateConfig = {
  /** The Clerk instance's Frontend API URL, without a trailing slash. Tokens must carry it as `iss`. */
  issuer: string;
  /** The URL clients call, exactly as they send it as the RFC 8707 `resource`. Tokens must carry it in `aud`. */
  resourceUrl: string;
  /** LiteLLM's origin on the replica's loopback interface. */
  upstream: string;
  upstreamKey: string;
  /** SHA-256 of LiteLLM's master key, so the gate can refuse that key without holding it. */
  masterKeyHash: string;
  port: number;
  maxBodyBytes: number;
  maxInFlightPerUser: number;
  maxInFlightPerKey: number;
};

export type BootstrapConfig = {
  upstream: string;
  upstreamKey: string;
  masterKey: string;
  budget: EndUserBudget;
  gateKey: GateKeyLimits;
  intervalMs: number;
};

export type AdminConfig = {
  port: number;
  /** LiteLLM's admin port inside the environment. Unset until Easy Auth is live on the app: the proxy then forwards
   *  nothing. */
  upstream: string | undefined;
  /** A URL on LiteLLM's public ingress that starts its app from zero. */
  wakeUrl: string;
  /** The Entra group whose members may use the dashboard. */
  groupId: string;
  maxBodyBytes: number;
  upstreamTimeoutMs: number;
  wakeTimeoutMs: number;
  wakePollMs: number;
};

type Env = Record<string, string | undefined>;

const DEFAULTS: Env = {
  PORT: "8080",
  MAX_BODY_BYTES: String(2 * 1024 * 1024),
  MAX_IN_FLIGHT_PER_USER: "4",
  MAX_IN_FLIGHT_PER_KEY: "32",
  RECONCILE_INTERVAL_SECONDS: "300",
  ADMIN_MAX_BODY_BYTES: String(10 * 1024 * 1024),
  ADMIN_UPSTREAM_TIMEOUT_SECONDS: "120",
  ADMIN_WAKE_TIMEOUT_SECONDS: "150",
  ADMIN_WAKE_POLL_SECONDS: "3",
};

function reader(env: Env) {
  const text = (name: string): string => {
    const value = env[name] || DEFAULTS[name];
    if (value === undefined) throw new Error(`${name} is not set`);
    return value;
  };
  const number = (name: string, integer: boolean): number => {
    const value = Number(text(name));
    if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value)))
      throw new Error(`${name} must be a positive ${integer ? "integer" : "number"}, not ${env[name]}`);
    return value;
  };
  const list = (name: string): string[] => {
    const items = text(name)
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "");
    if (items.length === 0) throw new Error(`${name} names nothing`);
    return items;
  };
  const origin = (name: string): string => {
    const value = text(name);
    if (!URL.canParse(value) || new URL(value).origin !== value)
      throw new Error(`${name} holds ${JSON.stringify(value)}, which is not a bare origin`);
    return value;
  };
  return {
    text,
    integer: (name: string) => number(name, true),
    amount: (name: string) => number(name, false),
    list,
    origin,
  };
}

const SHA256 = /^[0-9a-f]{64}$/;

function parseGate(env: Env): GateConfig {
  const read = reader(env);
  // The gate faces the internet. The master key belongs to the bootstrap container alone.
  if (env.LITELLM_MASTER_KEY !== undefined) throw new Error("LITELLM_MASTER_KEY must not reach the gate");
  const issuer = read.origin("CLERK_ISSUER");
  // The key set is fetched from the issuer, so a plain-HTTP issuer lets anyone on the path sign tokens. The opt-out
  // exists for the compose stack and the tests, where the issuer is a container on a private network.
  if (!issuer.startsWith("https://") && env.CLERK_GATE_ALLOW_HTTP_ISSUER !== "true")
    throw new Error("CLERK_ISSUER must be an https URL");
  const resourceUrl = read.text("RESOURCE_URL");
  const resource = URL.canParse(resourceUrl) ? new URL(resourceUrl) : undefined;
  if (resource?.protocol !== "https:" || resource.search !== "" || resource.hash !== "" || resourceUrl.endsWith("/"))
    throw new Error(`RESOURCE_URL holds ${JSON.stringify(resourceUrl)}, not an https URL with no trailing slash`);
  const port = read.integer("PORT");
  if (port > 65535) throw new Error(`PORT holds ${port}, not a port`);
  const masterKeyHash = read.text("MASTER_KEY_SHA256");
  if (!SHA256.test(masterKeyHash)) throw new Error("MASTER_KEY_SHA256 must be 64 lowercase hex digits");
  return {
    issuer,
    resourceUrl,
    upstream: read.origin("LITELLM_URL"),
    upstreamKey: read.text("LITELLM_KEY"),
    masterKeyHash,
    port,
    maxBodyBytes: read.integer("MAX_BODY_BYTES"),
    maxInFlightPerUser: read.integer("MAX_IN_FLIGHT_PER_USER"),
    maxInFlightPerKey: read.integer("MAX_IN_FLIGHT_PER_KEY"),
  };
}

function parseBootstrap(env: Env): BootstrapConfig {
  const read = reader(env);
  const endUserBudgetUsd = read.text("END_USER_BUDGET_USD");
  return {
    upstream: read.origin("LITELLM_URL"),
    upstreamKey: read.text("LITELLM_KEY"),
    masterKey: read.text("LITELLM_MASTER_KEY"),
    budget: {
      id: read.text("END_USER_BUDGET_ID"),
      maxBudgetUsd: endUserBudgetUsd === "unlimited" ? endUserBudgetUsd : read.amount("END_USER_BUDGET_USD"),
      duration: read.text("END_USER_BUDGET_DURATION"),
      rpm: read.integer("END_USER_RPM"),
    },
    gateKey: {
      maxBudgetUsd: read.amount("GATE_KEY_BUDGET_USD"),
      duration: read.text("GATE_KEY_BUDGET_DURATION"),
      models: read.list("GATE_KEY_MODELS"),
    },
    intervalMs: read.integer("RECONCILE_INTERVAL_SECONDS") * 1000,
  };
}

const GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseAdmin(env: Env): AdminConfig {
  const read = reader(env);
  // The admin app is reached by every signed-in member of the tenant. LiteLLM's own login stays in front of its data.
  if (env.LITELLM_MASTER_KEY !== undefined) throw new Error("LITELLM_MASTER_KEY must not reach the admin proxy");
  const port = read.integer("PORT");
  if (port > 65535) throw new Error(`PORT holds ${port}, not a port`);
  const wakeUrl = read.text("WAKE_URL");
  if (!URL.canParse(wakeUrl) || new URL(wakeUrl).protocol !== "https:")
    throw new Error(`WAKE_URL holds ${JSON.stringify(wakeUrl)}, not an https URL`);
  const groupId = read.text("ADMIN_GROUP_ID");
  if (!GROUP_ID.test(groupId)) throw new Error(`ADMIN_GROUP_ID holds ${JSON.stringify(groupId)}, not an object ID`);
  return {
    port,
    upstream: env.LITELLM_URL ? read.origin("LITELLM_URL") : undefined,
    wakeUrl,
    groupId,
    maxBodyBytes: read.integer("ADMIN_MAX_BODY_BYTES"),
    upstreamTimeoutMs: read.integer("ADMIN_UPSTREAM_TIMEOUT_SECONDS") * 1000,
    wakeTimeoutMs: read.integer("ADMIN_WAKE_TIMEOUT_SECONDS") * 1000,
    wakePollMs: read.integer("ADMIN_WAKE_POLL_SECONDS") * 1000,
  };
}

const PARSERS = { gate: parseGate, bootstrap: parseBootstrap, admin: parseAdmin };
export type Role = keyof typeof PARSERS;
export const isRole = (value: string | undefined): value is Role =>
  value !== undefined && Object.hasOwn(PARSERS, value);

/** Everything the container running `role` needs from its environment. Throws on the first bad variable. */
export function parseConfig<R extends Role>(role: R, env: Env): ReturnType<(typeof PARSERS)[R]> {
  return PARSERS[role](env) as ReturnType<(typeof PARSERS)[R]>;
}
