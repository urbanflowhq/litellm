import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { AdminConfig } from "./config.ts";

// The admin app's own probe path. LiteLLM serves nothing here, so it never shadows a UI route.
export const ADMIN_HEALTH_PATH = "/healthz";
// Easy Auth sets this on every request it lets through, and drops any copy the client sends.
const PRINCIPAL_HEADER = "x-ms-client-principal";
// Easy Auth's session cookies, which LiteLLM has no use for.
const EASY_AUTH_COOKIE = /^\s*AppServiceAuthSession/i;
// Never forwarded either way: they describe one connection, or the proxy sets them itself.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
  "content-encoding",
]);
const RETRY_AFTER_SECONDS = "30";

type Log = (entry: Record<string, unknown>) => void;

export type Principal = { groups: readonly string[]; overage: boolean; user: string | undefined };

/** The signed-in user Easy Auth describes in X-MS-CLIENT-PRINCIPAL, or undefined when the header is missing or
 *  malformed. A token whose groups did not fit is marked `overage`: its groups claim lists none of them. */
export function parsePrincipal(header: string | undefined): Principal | undefined {
  if (header === undefined || header === "") return undefined;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    return undefined;
  }
  const claims = (body as { claims?: unknown } | null)?.claims;
  if (!Array.isArray(claims)) return undefined;
  const typed = claims.filter(
    (claim): claim is { typ: string; val: string } => typeof claim?.typ === "string" && typeof claim?.val === "string",
  );
  return {
    groups: typed.filter((claim) => claim.typ === "groups").map((claim) => claim.val),
    overage: typed.some((claim) => claim.typ === "_claim_names" && claim.val.includes("groups")),
    user: typed.find((claim) => claim.typ === "preferred_username")?.val,
  };
}

/** Why the principal may not use the dashboard, or undefined when it may. */
export function refusal(principal: Principal | undefined, groupId: string): string | undefined {
  if (principal === undefined) return "no signed-in user";
  if (principal.overage) return "too many groups to check";
  if (!principal.groups.includes(groupId)) return "not in the admin group";
  return undefined;
}

function plain(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(`${message}\n`);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function forwardedHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || name.startsWith("x-ms-") || name.startsWith("x-forwarded-"))
      continue;
    if (name === "cookie") {
      const kept = (Array.isArray(value) ? value.join("; ") : value)
        .split(";")
        .filter((part) => part.trim() !== "" && !EASY_AUTH_COOKIE.test(part))
        .join(";")
        .trim();
      if (kept !== "") headers.set("cookie", kept);
      continue;
    }
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  // fetch would otherwise ask for compressed bodies and hand back decoded ones under the original headers.
  headers.set("accept-encoding", "identity");
  return headers;
}

function relay(res: ServerResponse, upstream: string, answer: Response): void {
  const headers: Record<string, string | string[]> = {};
  answer.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name) && name !== "set-cookie") headers[name] = value;
  });
  const cookies = answer.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  // A redirect LiteLLM builds from its own address would send the browser to a host it cannot reach.
  const location = answer.headers.get("location");
  if (location?.startsWith(upstream)) headers.location = location.slice(upstream.length) || "/";
  res.writeHead(answer.status, headers);
  if (answer.body === null) res.end();
  else Readable.fromWeb(answer.body as WebReadableStream<Uint8Array>).pipe(res);
}

export type Wake = () => Promise<boolean>;

/** Starts LiteLLM's app when it has scaled to zero, and waits until LiteLLM answers. Its internal port is plain TCP,
 *  which does not wake the app, so the wake goes to the app's public ingress. Concurrent callers share one wake. */
export function createWake(config: AdminConfig, fetchImpl: typeof fetch = fetch): Wake {
  let pending: Promise<boolean> | undefined;
  const run = async (): Promise<boolean> => {
    fetchImpl(config.wakeUrl, { signal: AbortSignal.timeout(config.wakeTimeoutMs) }).catch(() => undefined);
    const deadline = Date.now() + config.wakeTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const answer = await fetchImpl(`${config.upstream}/health/liveliness`, { signal: AbortSignal.timeout(5000) });
        if (answer.ok) return true;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, config.wakePollMs));
    }
    return false;
  };
  return () => {
    pending ??= run().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

/** The admin app's handler. Easy Auth signs the user in before any request arrives; this admits only members of the
 *  admin group, then forwards the request to LiteLLM's admin port. With no upstream configured it forwards nothing:
 *  the deploy sets one only once Easy Auth is live on the app. */
export function createAdmin(deps: {
  config: AdminConfig;
  log: Log;
  wake: Wake;
  fetch?: typeof fetch;
}): RequestListener {
  const { config, log, wake } = deps;
  const fetchImpl = deps.fetch ?? fetch;
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://admin");
    if (url.pathname === ADMIN_HEALTH_PATH) return plain(res, 200, "ok");
    const upstream = config.upstream;
    if (upstream === undefined) return plain(res, 503, "The dashboard opens once sign-in is in place.");

    const principal = parsePrincipal(firstHeader(req.headers[PRINCIPAL_HEADER]));
    const refused = refusal(principal, config.groupId);
    if (refused !== undefined) {
      log({ admin: "refused", reason: refused, user: principal?.user });
      return plain(res, 403, "This dashboard is for the developers group only.");
    }

    const body = await readBody(req, config.maxBodyBytes);
    if (body === undefined) return plain(res, 413, "Body too large");
    const target = `${upstream}${url.pathname}${url.search}`;
    const init = (): RequestInit => ({
      method: req.method ?? "GET",
      headers: forwardedHeaders(req),
      redirect: "manual",
      signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      ...(req.method === "GET" || req.method === "HEAD" ? {} : { body }),
    });

    let answer: Response;
    try {
      answer = await fetchImpl(target, init());
    } catch {
      if (!(await wake())) {
        log({ admin: "unreachable", method: req.method, path: url.pathname, user: principal?.user });
        return plain(res, 503, "LiteLLM is starting. Try again in a minute.", { "retry-after": RETRY_AFTER_SECONDS });
      }
      try {
        answer = await fetchImpl(target, init());
      } catch {
        return plain(res, 502, "LiteLLM did not answer.");
      }
    }
    log({ admin: req.method, path: url.pathname, status: answer.status, user: principal?.user });
    relay(res, upstream, answer);
  };
}

const firstHeader = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
