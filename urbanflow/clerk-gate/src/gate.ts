import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import type { Caller, Verify } from "./auth.ts";
import type { GateConfig } from "./config.ts";
import { type BodySchema, routeFor, shapeBody } from "./routes.ts";

export const HEALTH_PATH = "/healthz";
const METADATA_PATH = "/.well-known/oauth-protected-resource";
// LiteLLM takes the end user from this header before any other header or body field.
const END_USER_HEADER = "x-litellm-customer-id";
// The only client header LiteLLM sees. Every x-litellm-* header, cookie and forwarding header stops here.
const REQUEST_HEADERS = ["accept"] as const;
// LiteLLM's other response headers carry key spend, budgets and the provider's base URL.
const RESPONSE_HEADERS = ["content-type", "cache-control", "retry-after", "x-litellm-call-id"] as const;
// LiteLLM's own refusals, which tell the client what to change. Any other error body may carry provider internals.
const CLIENT_ERRORS = new Set([400, 401, 403, 404, 413, 422, 429]);
const KEYS_RETRY_SECONDS = "10";
// After the client leaves, how long the gate keeps reading LiteLLM's answer so LiteLLM bills the whole of it.
const DRAIN_MS = 5 * 60_000;
const LOGGED_ERROR_BYTES = 4096;

type Log = (entry: Record<string, unknown>) => void;
/** The caller as the gate's log and its in-flight count name it. */
const label = (caller: Caller): Record<string, string> =>
  caller.type === "user" ? { sub: caller.sub, client_id: caller.clientId } : { key: caller.id };

type Reply = { status: number; message: string; headers?: Record<string, string> };

function send(res: ServerResponse, reply: Reply, extra: Record<string, unknown> = {}): void {
  res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
  res.end(
    JSON.stringify({ error: { message: reply.message, type: "clerk_gate", code: String(reply.status), ...extra } }),
  );
}

async function readJsonObject(req: IncomingMessage, limit: number): Promise<Record<string, unknown> | Reply> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? ""))
    return { status: 415, message: "Send a JSON body" };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return { status: 413, message: "Body too large" };
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {}
  return { status: 400, message: "Send a JSON object" };
}

const isReply = (value: Record<string, unknown> | Reply): value is Reply => typeof value.status === "number";

/** Logs at most one entry per kind of refusal each second, so a flood of bad requests cannot flood the log. */
export function sampleRefusals(log: Log, now: () => number = Date.now) {
  const seen = new Map<string, { at: number; suppressed: number }>();
  return (kind: string, entry: Record<string, unknown>) => {
    const last = seen.get(kind);
    const at = now();
    if (last !== undefined && at - last.at < 1000) {
      last.suppressed += 1;
      return;
    }
    seen.set(kind, { at, suppressed: 0 });
    log({ refused: kind, ...entry, ...(last?.suppressed ? { suppressed: last.suppressed } : {}) });
  };
}

/** Whether `check` passed, asked at most once per `ttlMs`. A slow or failing upstream is not asked on every probe. */
export function cached(check: () => Promise<boolean>, ttlMs: number, now: () => number = Date.now) {
  let last: { at: number; result: Promise<boolean> } | undefined;
  return () => {
    if (last === undefined || now() - last.at >= ttlMs) last = { at: now(), result: check().catch(() => false) };
    return last.result;
  };
}

/** Ready when LiteLLM answers the gate's own key, which the bootstrap container creates. */
export const keyWorks = (config: Pick<GateConfig, "upstream" | "upstreamKey">) => async () => {
  const response = await fetch(`${config.upstream}/v1/models`, {
    headers: { authorization: `Bearer ${config.upstreamKey}` },
    signal: AbortSignal.timeout(3000),
  });
  await response.arrayBuffer();
  return response.status === 200;
};

export type GateDeps = {
  config: GateConfig;
  verify: Verify;
  ready: () => Promise<boolean>;
  log: Log;
  now?: () => number;
};

export function createGate({ config, verify, ready, log, now = Date.now }: GateDeps): RequestListener {
  const refuse = sampleRefusals(log, now);
  const inFlight = new Map<string, number>();
  const resource = new URL(config.resourceUrl);
  // The served `resource` is the configured string byte for byte: clients compare it without normalising.
  const metadata = JSON.stringify({
    resource: config.resourceUrl,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["profile", "email"],
  });
  const metadataPaths = new Set([METADATA_PATH, `${METADATA_PATH}${resource.pathname.replace(/\/$/, "")}`]);
  const unauthorized: Reply = {
    status: 401,
    message: "Unauthorized",
    headers: { "www-authenticate": `Bearer resource_metadata="${resource.origin}${METADATA_PATH}"` },
  };

  async function forward(
    req: IncomingMessage,
    res: ServerResponse,
    route: { method: string; path: string; body?: BodySchema },
    caller: Caller,
  ): Promise<number> {
    const sub = caller.type === "user" ? caller.sub : undefined;
    const headers: Record<string, string> =
      caller.type === "user"
        ? { authorization: `Bearer ${config.upstreamKey}`, [END_USER_HEADER]: caller.sub }
        : { authorization: `Bearer ${caller.key}` };
    for (const name of REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    let body: string | undefined;
    if (route.body !== undefined) {
      const parsed = await readJsonObject(req, config.maxBodyBytes);
      if (isReply(parsed)) {
        refuse("body", { status: parsed.status, ...label(caller) });
        send(res, parsed);
        return parsed.status;
      }
      const shaped = shapeBody(route.body, parsed, sub);
      if (!shaped.ok) {
        refuse("body", { status: 400, detail: shaped.message, ...label(caller) });
        send(res, { status: 400, message: shaped.message });
        return 400;
      }
      body = JSON.stringify(shaped.body);
      headers["content-type"] = "application/json";
    }

    // A client that hangs up does not stop the request: LiteLLM would bill only the part streamed so far, and the
    // provider call would go on outside the in-flight cap. The gate reads the answer to its end, for DRAIN_MS at most.
    const abort = new AbortController();
    let drain: NodeJS.Timeout | undefined;
    let settled = false;
    res.on("close", () => {
      if (!settled && !res.writableFinished) drain = setTimeout(() => abort.abort(), DRAIN_MS);
    });
    try {
      return await relay(res, route, headers, body, abort.signal);
    } finally {
      settled = true;
      clearTimeout(drain);
    }
  }

  async function relay(
    res: ServerResponse,
    route: { method: string; path: string },
    headers: Record<string, string>,
    body: string | undefined,
    signal: AbortSignal,
  ): Promise<number> {
    let upstream: Response;
    try {
      upstream = await fetch(`${config.upstream}${route.path}`, {
        method: route.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal,
        redirect: "manual",
      });
    } catch {
      if (!res.destroyed) send(res, { status: 502, message: "Upstream unavailable" });
      return 502;
    }
    const out: Record<string, string> = {};
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) out[name] = value;
    }
    if (upstream.status >= 400 && !CLIENT_ERRORS.has(upstream.status)) {
      const text = await upstream.text().catch(() => "");
      const callId = upstream.headers.get("x-litellm-call-id");
      log({ upstreamError: upstream.status, callId, body: text.slice(0, LOGGED_ERROR_BYTES) });
      if (!res.destroyed)
        send(
          res,
          {
            status: upstream.status,
            message: "The model could not serve this request",
            headers: { ...out, "content-type": "application/json" },
          },
          { call_id: callId },
        );
      return upstream.status;
    }
    if (!res.destroyed) {
      res.writeHead(upstream.status, out);
      // Sends the headers now, so a stream's first event is not held back until its first chunk.
      res.flushHeaders();
    }
    if (upstream.body !== null) {
      const reader = upstream.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.destroyed && !res.write(value))
            await new Promise((resume) => {
              res.once("drain", resume);
              res.once("close", resume);
            });
        }
      } catch {
        res.destroy();
        return upstream.status;
      }
    }
    res.end();
    return upstream.status;
  }

  type Outcome = { status: number; caller?: Caller };
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<Outcome> {
    const path = (req.url ?? "").split("?", 1)[0] ?? "";
    if (req.method === "GET" && path === HEALTH_PATH) {
      const status = (await ready()) ? 200 : 503;
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ ready: status === 200 }));
      return { status };
    }
    if (req.method === "GET" && metadataPaths.has(path)) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "max-age=300" }).end(metadata);
      return { status: 200 };
    }
    const route = routeFor(req.method, path);
    if (route === undefined) {
      refuse("route", { method: req.method, path: path.slice(0, 200) });
      send(res, { status: 404, message: "Not found" });
      return { status: 404 };
    }

    const verdict = await verify(req.headers.authorization);
    if (verdict.kind === "unavailable") {
      refuse("keys", { detail: verdict.reason });
      send(res, { status: 503, message: "Sign-in keys unavailable", headers: { "retry-after": KEYS_RETRY_SECONDS } });
      return { status: 503 };
    }
    if (verdict.kind === "invalid") {
      refuse(`token:${verdict.reason}`, {});
      send(res, unauthorized);
      return { status: 401 };
    }
    const { caller } = verdict;
    const [holder, most] =
      caller.type === "user" ? [caller.sub, config.maxInFlightPerUser] : [caller.id, config.maxInFlightPerKey];
    const held = inFlight.get(holder) ?? 0;
    if (held >= most) {
      refuse("in-flight", label(caller));
      send(res, { status: 429, message: "Too many requests in flight", headers: { "retry-after": "1" } });
      return { status: 429 };
    }
    // Held until LiteLLM has answered in full, not until the client leaves.
    inFlight.set(holder, held + 1);
    try {
      return { status: await forward(req, res, route, caller), caller };
    } finally {
      const left = (inFlight.get(holder) ?? 1) - 1;
      if (left === 0) inFlight.delete(holder);
      else inFlight.set(holder, left);
    }
  }

  return (req, res) => {
    const started = now();
    handle(req, res)
      .then(({ status, caller }) => {
        if (caller === undefined) return;
        const path = req.url?.split("?", 1)[0];
        log({ method: req.method, path, status, ...label(caller), ms: now() - started });
      })
      .catch((error: unknown) => {
        log({ error: error instanceof Error ? error.message : "unknown" });
        if (res.headersSent) res.destroy();
        else send(res, { status: 500, message: "Internal error" });
      });
  };
}
