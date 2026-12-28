import { createServer, type IncomingHttpHeaders, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createVerifier } from "./auth.ts";
import { type GateConfig, parseConfig } from "./config.ts";
import { cached, createGate, sampleRefusals } from "./gate.ts";
import { sha256, withMintedKeys } from "./minted-keys.ts";

const RESOURCE = "https://litellm.urbanflow.example";
const CLIENT = "c6sXVEcUFjdsJ2am";
const SUB = "user_2abcDEF";
const GATE_KEY = "sk-gate-key-for-tests-0001";
const MASTER_KEY = "sk-master-key-for-tests-01";
const METADATA_URL = `${RESOURCE}/.well-known/oauth-protected-resource`;

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
const seen: Seen[] = [];
let upstreamReply: (req: Seen, res: ServerResponse) => void;
let jwksUp = true;

const servers: Server[] = [];
const listen = (server: Server) =>
  new Promise<string>((resolve) => {
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });

let issuer: string;
let upstream: string;
let gate: string;
let ready = true;
let logs: Record<string, unknown>[] = [];
let privateKey: CryptoKey;
let foreignKey: CryptoKey;

type Mint = {
  claims?: Record<string, unknown>;
  typ?: string | null;
  alg?: string;
  key?: CryptoKey;
  expiresIn?: number;
};
const mint = async ({ claims = {}, typ = "at+jwt", key, expiresIn = 600 }: Mint = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: issuer, aud: RESOURCE, sub: SUB, client_id: CLIENT, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1", ...(typ === null ? {} : { typ }) })
    .setIssuedAt(now)
    .setExpirationTime(now + expiresIn)
    .sign(key ?? privateKey);
};

const env = (overrides: Record<string, string> = {}) => ({
  CLERK_ISSUER: issuer,
  CLERK_GATE_ALLOW_HTTP_ISSUER: "true",
  RESOURCE_URL: RESOURCE,
  LITELLM_URL: upstream,
  LITELLM_KEY: GATE_KEY,
  MASTER_KEY_SHA256: sha256(MASTER_KEY),
  MAX_IN_FLIGHT_PER_KEY: "3",
  MAX_IN_FLIGHT_PER_USER: "2",
  MAX_BODY_BYTES: "4096",
  ...overrides,
});

const startGate = (config: GateConfig) =>
  listen(
    createServer(
      createGate({
        config,
        verify: withMintedKeys(createVerifier(config), config),
        ready: async () => ready,
        log: (e) => logs.push(e),
      }),
    ),
  );

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  foreignKey = (await generateKeyPair("RS256")).privateKey;
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
  issuer = await listen(
    createServer((req, res) => {
      if (!jwksUp) return res.destroy();
      if (req.url === "/.well-known/jwks.json") res.end(JSON.stringify(jwks));
      else res.writeHead(404).end();
    }),
  );
  upstream = await listen(
    createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const entry = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        seen.push(entry);
        upstreamReply(entry, res);
      });
    }),
  );
  gate = await startGate(parseConfig("gate", env()));
});

afterAll(() => {
  for (const server of servers) server.close();
});

beforeEach(() => {
  seen.length = 0;
  logs = [];
  ready = true;
  jwksUp = true;
  upstreamReply = (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
});

type PostInit = { token?: string; path?: string; headers?: Record<string, string>; signal?: AbortSignal };
const post = async (body: unknown, init: PostInit = {}) =>
  fetch(`${gate}${init.path ?? "/v1/chat/completions"}`, {
    method: "POST",
    ...(init.signal === undefined ? {} : { signal: init.signal }),
    headers: {
      authorization: `Bearer ${init.token ?? (await mint())}`,
      "content-type": "application/json",
      ...init.headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const CHAT = { model: "m", messages: [{ role: "user", content: "hi" }] };
const forwarded = (): Seen => {
  expect(seen).toHaveLength(1);
  return seen[0] as Seen;
};
const forwardedBody = () => JSON.parse(forwarded().body) as Record<string, unknown>;

describe("a valid Clerk OAuth access token", () => {
  it("reaches LiteLLM with the gate's key in place of the client's token", async () => {
    const response = await post(CHAT);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(forwarded().headers.authorization).toBe(`Bearer ${GATE_KEY}`);
    expect(forwarded().url).toBe("/v1/chat/completions");
  });

  it("is accepted with an audience array that contains the resource", async () => {
    expect((await post(CHAT, { token: await mint({ claims: { aud: ["other", RESOURCE] } }) })).status).toBe(200);
  });

  it("is accepted from any OAuth application, and the application is logged", async () => {
    expect((await post(CHAT, { token: await mint({ claims: { client_id: "another-app" } }) })).status).toBe(200);
    expect(logs).toContainEqual(expect.objectContaining({ sub: SUB, client_id: "another-app", status: 200 }));
  });

  it("is accepted with application/at+jwt, the other spelling RFC 9068 allows", async () => {
    expect((await post(CHAT, { token: await mint({ typ: "application/at+jwt" }) })).status).toBe(200);
  });

  it("is accepted up to 60 seconds after it expired", async () => {
    expect((await post(CHAT, { token: await mint({ expiresIn: -50 }) })).status).toBe(200);
  });
});

describe("tokens refused with 401 that point at the resource metadata and never reach LiteLLM", () => {
  const cases: Record<string, () => Promise<string>> = {
    "a Clerk session token (typ JWT)": () => mint({ typ: "JWT" }),
    "a token with no typ": () => mint({ typ: null }),
    "another issuer": () => mint({ claims: { iss: "https://evil.example" } }),
    "another audience": () => mint({ claims: { aud: "https://evil.example" } }),
    "the resource with a trailing slash as audience": () => mint({ claims: { aud: `${RESOURCE}/` } }),
    "no audience": () => mint({ claims: { aud: undefined } }),
    "no client_id": () => mint({ claims: { client_id: undefined } }),
    "an empty client_id": () => mint({ claims: { client_id: "" } }),
    "no sub": () => mint({ claims: { sub: undefined } }),
    "a subject that is not a Clerk user": () => mint({ claims: { sub: "org_2abc" } }),
    "a subject that would inject a header": () => mint({ claims: { sub: "user_1\r\nx-injected: 1" } }),
    "a token expired for more than 60 seconds": () => mint({ expiresIn: -90 }),
    "a token with no exp": async () => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ iss: issuer, aud: RESOURCE, sub: SUB, client_id: CLIENT, iat: now })
        .setProtectedHeader({ alg: "RS256", kid: "k1", typ: "at+jwt" })
        .sign(privateKey);
    },
    "a signature from another key": () => mint({ key: foreignKey }),
    "an HS256 token": async () =>
      new SignJWT({ iss: issuer, aud: RESOURCE, sub: SUB, client_id: CLIENT })
        .setProtectedHeader({ alg: "HS256", kid: "k1", typ: "at+jwt" })
        .setExpirationTime("10m")
        .sign(new TextEncoder().encode("a-shared-secret-of-at-least-32-bytes!")),
    "an unsigned token": async () => {
      const [, payload] = (await mint()).split(".");
      return `${Buffer.from('{"alg":"none","typ":"at+jwt"}').toString("base64url")}.${payload}.`;
    },
    "the gate's own LiteLLM key": async () => GATE_KEY,
  };
  for (const [name, token] of Object.entries(cases)) {
    it(name, async () => {
      const response = await post(CHAT, { token: await token() });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
      expect(await response.json()).toEqual({ error: { message: "Unauthorized", type: "clerk_gate", code: "401" } });
      expect(seen).toEqual([]);
    });
  }

  it("a request with no Authorization header", async () => {
    const response = await fetch(`${gate}/v1/models`);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
    expect(seen).toEqual([]);
  });
});

describe("a key minted in LiteLLM", () => {
  const isLookup = (req: Seen) => req.method === "GET" && req.url === "/v1/models";
  // Each test uses its own key: the gate remembers an accepted one.
  let count = 0;
  const newKey = () => `sk-minted-key-for-tests-${++count}`;

  it("reaches LiteLLM as itself, naming no end user, and only its hash is logged", async () => {
    const key = newKey();
    expect((await post(CHAT, { token: key })).status).toBe(200);
    const request = seen.find((each) => !isLookup(each)) as Seen;
    expect(request.headers.authorization).toBe(`Bearer ${key}`);
    expect(request.headers["x-litellm-customer-id"]).toBeUndefined();
    expect(JSON.parse(request.body)).toEqual(CHAT);
    expect(logs).toContainEqual(expect.objectContaining({ key: sha256(key).slice(0, 12), status: 200 }));
    expect(JSON.stringify(logs)).not.toContain(key);
  });

  it("is looked up once while it is remembered", async () => {
    const key = newKey();
    await post(CHAT, { token: key });
    await post(CHAT, { token: key });
    expect(seen.filter(isLookup)).toHaveLength(1);
    expect(seen).toHaveLength(3);
  });

  it("gets the same route list and body rules as a Clerk token", async () => {
    const key = newKey();
    expect((await post({}, { token: key, path: "/key/generate" })).status).toBe(404);
    expect((await post({ ...CHAT, user: "mallory" }, { token: key })).status).toBe(400);
    expect(seen.filter((each) => !isLookup(each))).toHaveLength(0);
  });

  it("is answered 401 when LiteLLM refuses it, and its body never reaches LiteLLM", async () => {
    upstreamReply = (_req, res) => res.writeHead(401).end("{}");
    const response = await post(CHAT, { token: newKey() });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
    expect(seen.every(isLookup)).toBe(true);
  });

  it("is answered 503, not 401, when LiteLLM cannot say", async () => {
    upstreamReply = (_req, res) => res.writeHead(500).end("{}");
    expect((await post(CHAT, { token: newKey() })).status).toBe(503);
  });

  for (const [name, key] of [
    ["master key", MASTER_KEY],
    ["gate's own key", GATE_KEY],
  ] as const)
    it(`is refused without asking LiteLLM when it is the ${name}`, async () => {
      expect((await post(CHAT, { token: key })).status).toBe(401);
      expect(seen).toHaveLength(0);
    });

  it("may have MAX_IN_FLIGHT_PER_KEY requests in flight, and the next gets 429", async () => {
    const key = newKey();
    const held: ServerResponse[] = [];
    upstreamReply = (req, res) => {
      if (isLookup(req)) res.writeHead(200).end("{}");
      else held.push(res);
    };
    const first = [post(CHAT, { token: key }), post(CHAT, { token: key }), post(CHAT, { token: key })];
    await expect.poll(() => held.length).toBe(3);
    expect((await post(CHAT, { token: key })).status).toBe(429);
    for (const res of held) res.writeHead(200).end("{}");
    expect((await Promise.all(first)).map((each) => each.status)).toEqual([200, 200, 200]);
  });
});

describe("when the key set cannot be read", () => {
  it("answers 503 with retry-after, not 401, and does not call LiteLLM", async () => {
    jwksUp = false;
    const config = parseConfig("gate", env());
    const cold = await startGate(config);
    const response = await fetch(`${cold}/v1/models`, { headers: { authorization: `Bearer ${await mint()}` } });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(seen).toEqual([]);
  });

  it("still answers 401 to a token that is not a JWT, without fetching keys", async () => {
    jwksUp = false;
    const cold = await startGate(parseConfig("gate", env()));
    const response = await fetch(`${cold}/v1/models`, { headers: { authorization: "Bearer nope" } });
    expect(response.status).toBe(401);
  });
});

describe("the protected resource metadata (RFC 9728)", () => {
  it("names the resource exactly as configured and the Clerk instance as its authorization server", async () => {
    const response = await fetch(`${gate}/.well-known/oauth-protected-resource`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { resource: string };
    expect(body).toEqual({
      resource: RESOURCE,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["profile", "email"],
    });
    expect(body.resource.endsWith("/")).toBe(false);
  });

  it("is also served at the path-suffixed location when the resource URL has a path, and keeps that path", async () => {
    const withPath = await startGate(parseConfig("gate", env({ RESOURCE_URL: `${RESOURCE}/llm` })));
    const suffixed = await fetch(`${withPath}/.well-known/oauth-protected-resource/llm`);
    expect(suffixed.status).toBe(200);
    expect(((await suffixed.json()) as { resource: string }).resource).toBe(`${RESOURCE}/llm`);
    expect((await fetch(`${withPath}/.well-known/oauth-protected-resource`)).status).toBe(200);
    const refused = await fetch(`${withPath}/v1/models`);
    expect(refused.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
  });
});

describe("the route allowlist", () => {
  const open = [
    ["POST", "/v1/chat/completions", CHAT],
    ["POST", "/chat/completions", CHAT],
    ["POST", "/v1/responses", { model: "m", input: "hi" }],
    ["POST", "/responses", { model: "m", input: "hi" }],
    ["POST", "/v1/embeddings", { model: "m", input: "hi" }],
    ["POST", "/embeddings", { model: "m", input: "hi" }],
    ["GET", "/v1/models", undefined],
    ["GET", "/models", undefined],
  ] as const;
  for (const [method, path, body] of open) {
    it(`forwards ${method} ${path} with the end user pinned`, async () => {
      const response = await fetch(`${gate}${path}`, {
        method,
        headers: { authorization: `Bearer ${await mint()}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(response.status).toBe(200);
      expect(forwarded()).toMatchObject({ method, url: path });
      expect(forwarded().headers["x-litellm-customer-id"]).toBe(SUB);
    });
  }

  const closed = [
    ["GET", "/"],
    ["GET", "/ui/"],
    ["POST", "/key/generate"],
    ["GET", "/key/info"],
    ["POST", "/budget/new"],
    ["GET", "/spend/logs"],
    ["POST", "/customer/new"],
    ["GET", "/health/readiness"],
    ["GET", "/metrics"],
    ["POST", "/v1/messages"],
    ["POST", "/messages"],
    ["POST", "/anthropic/v1/messages"],
    ["POST", "/v1/messages/count_tokens"],
    ["GET", "/v1/responses/resp_1"],
    ["DELETE", "/v1/responses/resp_1"],
    ["POST", "/v1/files"],
    ["POST", "/v1/images/edits"],
    ["POST", "/openai/deployments/m/chat/completions"],
    ["GET", "/v1/models/m"],
    ["POST", "/v1/chat/completions/"],
    ["POST", "//v1/chat/completions"],
    ["POST", "/V1/chat/completions"],
    ["POST", "/v1/chat/completions/../../key/generate"],
    ["POST", "/v1/chat/completions/..%2f..%2fkey/generate"],
    ["POST", "/v1/chat/completions;/key/generate"],
    ["POST", "/v1/models"],
    ["GET", "/v1/chat/completions"],
    ["OPTIONS", "/v1/chat/completions"],
    ["POST", "/.well-known/oauth-protected-resource"],
  ] as const;
  for (const [method, path] of closed) {
    it(`answers 404 to ${method} ${path} without calling LiteLLM`, async () => {
      const token = await mint();
      // A raw request: fetch would normalise dot segments before they reach the gate.
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(gate, {
          method,
          path,
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end(method === "GET" || method === "DELETE" ? undefined : "{}");
      });
      expect(status).toBe(404);
      expect(seen).toEqual([]);
    });
  }

  it("drops the query string, so a client cannot pick the provider API version", async () => {
    await post(CHAT, { path: "/v1/chat/completions?api-version=2020-01-01&user=mallory" });
    expect(forwarded().url).toBe("/v1/chat/completions");
  });
});

describe("image generation", () => {
  const path = "/v1/images/generations";
  const prompt = "A watercolor of a tree-lined street";

  it.each(["gemini-nano-banana-2.1", "gpt-image-2"])(
    "returns one image for %s and attributes the call",
    async (model) => {
      const image = { data: [{ b64_json: "aW1hZ2U=" }] };
      upstreamReply = (_req, res) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(image));

      const response = await post({ model, prompt, n: 4 }, { path });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(image);
      expect(forwarded().url).toBe(path);
      expect(forwarded().headers["x-litellm-customer-id"]).toBe(SUB);
      expect(forwardedBody()).toEqual({ model, prompt, n: 1 });
    },
  );

  it.each([
    ["missing model", { prompt }],
    ["missing prompt", { model: "m" }],
    ["empty prompt", { model: "m", prompt: "   " }],
    ["a list of prompts", { model: "m", prompt: [prompt] }],
    ["a list of models", { model: "m,m", prompt }],
    ["a caller-supplied user", { model: "m", prompt, user: "user_other" }],
    ["a client-specified image size", { model: "m", prompt, size: "2048x2048" }],
  ])("refuses %s before calling LiteLLM", async (_reason, body) => {
    expect((await post(body, { path })).status).toBe(400);
    expect(seen).toEqual([]);
  });
});

describe("the body LiteLLM gets", () => {
  it("names the token's subject as the end user, in the header and as user", async () => {
    await post(CHAT);
    expect(forwardedBody().user).toBe(SUB);
    expect(forwarded().headers["x-litellm-customer-id"]).toBe(SUB);
  });

  it("passes OpenAI SDK tool calling, structured output, usage streaming and reasoning effort unchanged", async () => {
    const tools = [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }];
    const chat = {
      ...CHAT,
      tools,
      tool_choice: "auto",
      parallel_tool_calls: true,
      response_format: { type: "json_object" },
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: "low",
      temperature: 0.2,
      max_completion_tokens: 50,
    };
    await post(chat);
    expect(forwardedBody()).toEqual({ ...chat, user: SUB });
    seen.length = 0;
    const responses = {
      model: "m",
      input: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", name: "f", parameters: {} }],
      tool_choice: "required",
      parallel_tool_calls: false,
      reasoning: { effort: "low" },
      text: { format: { type: "json_object" } },
      max_output_tokens: 50,
    };
    await post(responses, { path: "/v1/responses" });
    expect(forwardedBody()).toEqual({ ...responses, store: false, user: SUB });
  });

  const refused: Record<string, [string, Record<string, unknown>]> = {
    custom_llm_provider: ["/v1/chat/completions", { ...CHAT, custom_llm_provider: "openai" }],
    num_retries: ["/v1/chat/completions", { ...CHAT, num_retries: 50 }],
    fallbacks: ["/v1/chat/completions", { ...CHAT, fallbacks: ["x"] }],
    context_window_fallbacks: ["/v1/chat/completions", { ...CHAT, context_window_fallbacks: [] }],
    timeout: ["/v1/chat/completions", { ...CHAT, timeout: 1 }],
    stream_timeout: ["/v1/chat/completions", { ...CHAT, stream_timeout: 1 }],
    tags: ["/v1/chat/completions", { ...CHAT, tags: ["free"] }],
    guardrails: ["/v1/chat/completions", { ...CHAT, guardrails: [] }],
    metadata: ["/v1/chat/completions", { ...CHAT, metadata: { user_id: "mallory" } }],
    user: ["/v1/chat/completions", { ...CHAT, user: "mallory" }],
    api_key: ["/v1/chat/completions", { ...CHAT, api_key: "client-key" }],
    api_base: ["/v1/chat/completions", { ...CHAT, api_base: "https://evil.example" }],
    mock_response: ["/v1/chat/completions", { ...CHAT, mock_response: "free" }],
    service_tier: ["/v1/chat/completions", { ...CHAT, service_tier: "priority" }],
    "a provider-side tool": ["/v1/chat/completions", { ...CHAT, tools: [{ type: "web_search" }] }],
    background: ["/v1/responses", { model: "m", input: "hi", background: true }],
    previous_response_id: ["/v1/responses", { model: "m", input: "hi", previous_response_id: "resp_1" }],
    conversation: ["/v1/responses", { model: "m", input: "hi", conversation: "conv_1" }],
    prompt: ["/v1/responses", { model: "m", input: "hi", prompt: { id: "p" } }],
    prompt_id: ["/v1/responses", { model: "m", input: "hi", prompt_id: "p" }],
    "a remote MCP tool": ["/v1/responses", { model: "m", input: "hi", tools: [{ type: "mcp", server_url: "x" }] }],
    "user on embeddings": ["/v1/embeddings", { model: "m", input: "hi", user: "mallory" }],
    "a non-integer max_tokens": ["/v1/chat/completions", { ...CHAT, max_tokens: "lots" }],
    "a comma-separated model, which LiteLLM sends to each": ["/v1/chat/completions", { ...CHAT, model: "m,m,m" }],
    "a model that is not a string": ["/v1/chat/completions", { ...CHAT, model: ["m", "m"] }],
    "a comma-separated model on responses": ["/v1/responses", { model: "m,m", input: "hi" }],
    "a comma-separated model on embeddings": ["/v1/embeddings", { model: "m,m", input: "hi" }],
    "a batch of message lists": ["/v1/chat/completions", { model: "m", messages: [[{ role: "user", content: "a" }]] }],
  };
  for (const [name, [path, body]] of Object.entries(refused)) {
    it(`refuses ${name} with 400 and does not call LiteLLM`, async () => {
      const response = await post(body, { path });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { type: string } }).error.type).toBe("clerk_gate");
      expect(seen).toEqual([]);
    });
  }

  it("forces store off on responses", async () => {
    await post({ model: "m", input: "hi", store: true }, { path: "/v1/responses" });
    expect(forwardedBody().store).toBe(false);
  });

  it("caps n at 1", async () => {
    await post({ ...CHAT, n: 8 });
    expect(forwardedBody().n).toBe(1);
  });

  for (const [path, field, body] of [
    ["/v1/chat/completions", "max_tokens", CHAT],
    ["/v1/chat/completions", "max_completion_tokens", CHAT],
    ["/v1/responses", "max_output_tokens", { model: "m", input: "hi" }],
  ] as const) {
    it(`forwards ${field} on ${path} unchanged, however large`, async () => {
      await post({ ...body, [field]: 1_000_000 }, { path });
      expect(forwardedBody()[field]).toBe(1_000_000);
    });

    it(`refuses a ${field} on ${path} that is not a positive integer`, async () => {
      expect((await post({ ...body, [field]: 0 }, { path })).status).toBe(400);
      expect(seen).toEqual([]);
    });
  }

  it("adds no output cap when the client names none, so the model's own maximum applies", async () => {
    await post(CHAT);
    expect(Object.keys(forwardedBody())).not.toContain("max_completion_tokens");
    expect(Object.keys(forwardedBody())).not.toContain("max_tokens");
    seen.length = 0;
    await post({ model: "m", input: "hi" }, { path: "/v1/responses" });
    expect(Object.keys(forwardedBody())).not.toContain("max_output_tokens");
  });

  it("is not taken from any client header", async () => {
    await post(CHAT, {
      headers: {
        "x-litellm-customer-id": "mallory",
        "x-litellm-end-user-id": "mallory",
        "x-litellm-tags": "mallory",
        "openai-beta": "mallory",
        "anthropic-beta": "mallory",
        "x-forwarded-for": "10.0.0.1",
        cookie: "token=mallory",
        "x-api-key": "mallory",
      },
    });
    const headers = forwarded().headers;
    expect(headers["x-litellm-customer-id"]).toBe(SUB);
    expect(JSON.stringify(headers)).not.toContain("mallory");
    expect(headers["x-forwarded-for"]).toBeUndefined();
  });

  for (const [name, body, type, status] of [
    ["a JSON array", "[]", "application/json", 400],
    ["broken JSON", "{", "application/json", 400],
    ["a form body", "user=mallory", "application/x-www-form-urlencoded", 415],
    [
      "a body over the limit",
      JSON.stringify({ ...CHAT, messages: [{ role: "user", content: "x".repeat(5000) }] }),
      "application/json",
      413,
    ],
  ] as const) {
    it(`stops ${name} at the gate with ${status}`, async () => {
      const response = await post(body, { headers: { "content-type": type } });
      expect(response.status).toBe(status);
      expect(seen).toEqual([]);
    });
  }
});

describe("what comes back", () => {
  it("passes LiteLLM's client errors through, without its internal headers", async () => {
    upstreamReply = (_req, res) =>
      res
        .writeHead(422, {
          "content-type": "application/json",
          "retry-after": "7",
          "x-litellm-key-spend": "1.5",
          "x-litellm-model-api-base": "https://foundry.internal",
          "set-cookie": "a=b",
        })
        .end('{"error":{"message":"Budget exceeded"}}');
    const response = await post(CHAT);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: { message: "Budget exceeded" } });
    expect(response.headers.get("retry-after")).toBe("7");
    expect(response.headers.get("x-litellm-key-spend")).toBeNull();
    expect(response.headers.get("x-litellm-model-api-base")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("replaces a server error's body with a fixed one that carries the call id, and logs the original", async () => {
    upstreamReply = (_req, res) =>
      res
        .writeHead(500, { "content-type": "application/json", "x-litellm-call-id": "call-1" })
        .end('{"error":{"message":"AzureException https://uf-litellm-nonprod-ai.openai.azure.com said no"}}');
    const response = await post(CHAT);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("azure.com");
    expect(JSON.parse(text).error).toMatchObject({ type: "clerk_gate", code: "500", call_id: "call-1" });
    expect(response.headers.get("x-litellm-call-id")).toBe("call-1");
    expect(logs).toContainEqual(expect.objectContaining({ upstreamError: 500, callId: "call-1" }));
    expect(JSON.stringify(logs)).toContain("azure.com");
  });

  it("delivers a stream's first event while LiteLLM is still producing the rest", async () => {
    let finish = () => {};
    upstreamReply = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      finish = () => res.end("data: [DONE]\n\n");
    };
    const response = await post({ ...CHAT, stream: true });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
    finish();
    const rest = await reader.read();
    expect(new TextDecoder().decode(rest.value)).toBe("data: [DONE]\n\n");
  });

  it("answers 502 when LiteLLM is unreachable", async () => {
    upstreamReply = (_req, res) => res.destroy();
    expect((await post(CHAT)).status).toBe(502);
  });
});

describe("requests in flight per user", () => {
  it("are capped: the next request gets 429 while another user is served, and the slot frees on completion", async () => {
    const release: (() => void)[] = [];
    upstreamReply = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: open\n\n");
      release.push(() => res.end());
    };
    const held = [await post(CHAT), await post(CHAT)];
    const third = await post(CHAT);
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("1");
    const other = await post(CHAT, { token: await mint({ claims: { sub: "user_other" } }) });
    expect(other.status).toBe(200);
    for (const done of release) done();
    await Promise.all([...held, other].map((response) => response.text()));
    upstreamReply = (_req, res) => res.writeHead(200).end("{}");
    expect((await post(CHAT)).status).toBe(200);
  });
});

describe("a client that hangs up mid-stream", () => {
  it("leaves LiteLLM's answer read to its end, and holds its in-flight slot until then", async () => {
    const finishes: (() => void)[] = [];
    const ended: Promise<boolean>[] = [];
    upstreamReply = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      ended.push(new Promise((resolve) => res.on("close", () => resolve(res.writableFinished))));
      finishes.push(() => res.end("data: [DONE]\n\n"));
    };
    const sub = "user_hangsup";
    const token = await mint({ claims: { sub } });
    for (let i = 0; i < 2; i++) {
      const abort = new AbortController();
      const response = await post({ ...CHAT, stream: true }, { token, signal: abort.signal });
      await (response.body as ReadableStream<Uint8Array>).getReader().read();
      abort.abort();
    }
    await new Promise((tick) => setTimeout(tick, 50));
    expect((await post(CHAT, { token })).status).toBe(429);
    for (const finish of finishes) finish();
    expect(await Promise.all(ended)).toEqual([true, true]);
  });
});

describe("the health route", () => {
  it("needs no token and reports whether the gate's LiteLLM key works", async () => {
    expect((await fetch(`${gate}/healthz`)).status).toBe(200);
    ready = false;
    expect((await fetch(`${gate}/healthz`)).status).toBe(503);
  });

  it("asks LiteLLM at most once per interval", async () => {
    let clock = 0;
    let calls = 0;
    const check = cached(
      async () => ++calls > 0,
      5000,
      () => clock,
    );
    await check();
    await check();
    expect(calls).toBe(1);
    clock = 5000;
    await check();
    expect(calls).toBe(2);
  });
});

describe("refusal logs", () => {
  it("hold one entry per kind each second and count what they dropped", () => {
    let clock = 0;
    const entries: Record<string, unknown>[] = [];
    const refuse = sampleRefusals(
      (entry) => entries.push(entry),
      () => clock,
    );
    for (let i = 0; i < 5; i++) refuse("route", {});
    refuse("body", {});
    clock = 1000;
    refuse("route", {});
    expect(entries).toEqual([{ refused: "route" }, { refused: "body" }, { refused: "route", suppressed: 4 }]);
  });
});
