import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createAdmin, createWake, parsePrincipal, refusal, type Wake } from "./admin.ts";
import { type AdminConfig, parseConfig } from "./config.ts";

const GROUP = "b67b6149-db58-4465-8bb6-46b2c221f445";
const OTHER = "00000000-0000-0000-0000-000000000000";
const principal = (claims: { typ: string; val: string }[]) =>
  Buffer.from(JSON.stringify({ auth_typ: "aad", claims })).toString("base64");
const member = principal([
  { typ: "preferred_username", val: "dev@urbanflow.co" },
  { typ: "groups", val: OTHER },
  { typ: "groups", val: GROUP },
]);

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
/** Stands in for LiteLLM: records each request and answers as `answer` says. */
async function fakeLitellm(
  answer: (
    seen: Seen,
    origin: string,
  ) => { status: number; headers?: Record<string, string | string[]>; body?: string },
) {
  const seen: Seen[] = [];
  let origin = "";
  origin = await listen(
    createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      };
      seen.push(request);
      const reply = answer(request, origin);
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body ?? "");
    }),
  );
  return { origin, seen };
}

function configFor(upstream: string | undefined): AdminConfig {
  return {
    port: 0,
    upstream,
    wakeUrl: "https://litellm.example/healthz",
    groupId: GROUP,
    maxBodyBytes: 1024,
    upstreamTimeoutMs: 5000,
    wakeTimeoutMs: 1000,
    wakePollMs: 10,
  };
}

async function admin(upstream: string | undefined, wake: Wake = async () => false) {
  const logs: Record<string, unknown>[] = [];
  const url = await listen(createServer(createAdmin({ config: configFor(upstream), log: (e) => logs.push(e), wake })));
  return { url, logs };
}

describe("parsePrincipal", () => {
  it("reads the groups and the user from Easy Auth's header", () => {
    expect(parsePrincipal(member)).toEqual({ groups: [OTHER, GROUP], overage: false, user: "dev@urbanflow.co" });
  });

  it("marks a token whose groups did not fit", () => {
    const overage = principal([{ typ: "_claim_names", val: '{"groups":"src1"}' }]);
    expect(parsePrincipal(overage)?.overage).toBe(true);
  });

  it.each([undefined, "", "not base64 json", Buffer.from('{"claims":"x"}').toString("base64")])(
    "returns nothing for the header %j",
    (header) => {
      expect(parsePrincipal(header)).toBeUndefined();
    },
  );
});

describe("refusal", () => {
  it("admits a member of the group and no one else", () => {
    expect(refusal(parsePrincipal(member), GROUP)).toBeUndefined();
    expect(refusal(parsePrincipal(principal([{ typ: "groups", val: OTHER }])), GROUP)).toBe("not in the admin group");
    expect(refusal(undefined, GROUP)).toBe("no signed-in user");
    expect(refusal({ groups: [GROUP], overage: true, user: undefined }, GROUP)).toBe("too many groups to check");
  });
});

describe("the admin proxy", () => {
  it("answers its probe without a signed-in user and without LiteLLM", async () => {
    const { url } = await admin(undefined);
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
  });

  it("forwards nothing while it has no upstream, even for a member", async () => {
    const { url } = await admin(undefined);
    const answer = await fetch(`${url}/ui/`, { headers: { "x-ms-client-principal": member } });
    expect(answer.status).toBe(503);
  });

  it.each([
    ["no principal", undefined],
    ["another group", principal([{ typ: "groups", val: OTHER }])],
    ["a group overage", principal([{ typ: "_claim_names", val: '{"groups":"src1"}' }])],
  ])("refuses %s without reaching LiteLLM", async (_, header) => {
    const litellm = await fakeLitellm(() => ({ status: 200 }));
    const { url } = await admin(litellm.origin);
    const answer = await fetch(`${url}/ui/`, {
      headers: header === undefined ? {} : { "x-ms-client-principal": header },
    });
    expect(answer.status).toBe(403);
    expect(litellm.seen).toEqual([]);
  });

  it("forwards a member's request without Easy Auth's headers or cookies", async () => {
    const litellm = await fakeLitellm(() => ({
      status: 201,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    }));
    const { url, logs } = await admin(litellm.origin);
    const answer = await fetch(`${url}/key/generate?team=a`, {
      method: "POST",
      headers: {
        "x-ms-client-principal": member,
        "x-ms-token-aad-id-token": "secret-token",
        "x-forwarded-for": "203.0.113.9",
        authorization: "Bearer sk-ui-session",
        cookie: "AppServiceAuthSession=abc; token=ui-session; AppServiceAuthSession1=def",
        "content-type": "application/json",
      },
      body: '{"models":[]}',
    });
    expect(answer.status).toBe(201);
    expect(await answer.json()).toEqual({ ok: true });
    const [seen] = litellm.seen;
    expect(seen).toMatchObject({ method: "POST", url: "/key/generate?team=a", body: '{"models":[]}' });
    expect(seen?.headers).toMatchObject({ authorization: "Bearer sk-ui-session", cookie: "token=ui-session" });
    expect(
      Object.keys(seen?.headers ?? {}).filter((h) => h.startsWith("x-ms-") || h.startsWith("x-forwarded-")),
    ).toEqual([]);
    expect(logs).toContainEqual({ admin: "POST", path: "/key/generate", status: 201, user: "dev@urbanflow.co" });
  });

  it("passes LiteLLM's cookies back and keeps its redirects on the admin host", async () => {
    const litellm = await fakeLitellm((_, origin) => ({
      status: 303,
      headers: { location: `${origin}/ui/?login=success`, "set-cookie": ["token=new; Path=/; HttpOnly", "seen=1"] },
    }));
    const { url } = await admin(litellm.origin);
    const answer = await fetch(`${url}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "x-ms-client-principal": member, "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=x",
    });
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe("/ui/?login=success");
    expect(answer.headers.getSetCookie()).toEqual(["token=new; Path=/; HttpOnly", "seen=1"]);
  });

  it("refuses a body over its limit", async () => {
    const litellm = await fakeLitellm(() => ({ status: 200 }));
    const { url } = await admin(litellm.origin);
    const answer = await fetch(`${url}/key/generate`, {
      method: "POST",
      headers: { "x-ms-client-principal": member },
      body: "x".repeat(2048),
    });
    expect(answer.status).toBe(413);
    expect(litellm.seen).toEqual([]);
  });

  it("wakes LiteLLM when it does not answer, then forwards the request", async () => {
    const litellm = await fakeLitellm(() => ({ status: 200, body: "dashboard" }));
    let down = true;
    let wakes = 0;
    const flaky: typeof fetch = (input, init) =>
      down ? Promise.reject(new TypeError("fetch failed")) : fetch(input, init);
    const logs: Record<string, unknown>[] = [];
    const url = await listen(
      createServer(
        createAdmin({
          config: configFor(litellm.origin),
          log: (e) => logs.push(e),
          fetch: flaky,
          wake: async () => {
            wakes += 1;
            down = false;
            return true;
          },
        }),
      ),
    );
    const answer = await fetch(`${url}/ui/`, { headers: { "x-ms-client-principal": member } });
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("dashboard");
    expect(wakes).toBe(1);
  });

  it("says LiteLLM is starting when the wake times out", async () => {
    const { url } = await admin("http://127.0.0.1:9", async () => false);
    const answer = await fetch(`${url}/ui/`, { headers: { "x-ms-client-principal": member } });
    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("30");
  });
});

describe("createWake", () => {
  it("calls the public wake URL, then waits for LiteLLM's liveliness, and shares one wake between callers", async () => {
    const calls: string[] = [];
    let polls = 0;
    const fake: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/health/liveliness")) {
        polls += 1;
        return new Response(null, { status: polls < 3 ? 503 : 200 });
      }
      return new Response(null, { status: 200 });
    };
    const wake = createWake(configFor("http://litellm:4000"), fake);
    expect(await Promise.all([wake(), wake()])).toEqual([true, true]);
    expect(calls.filter((c) => c === "https://litellm.example/healthz")).toHaveLength(1);
    expect(polls).toBe(3);
  });

  it("gives up after its timeout", async () => {
    const fake: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await createWake({ ...configFor("http://litellm:4000"), wakeTimeoutMs: 50 }, fake)()).toBe(false);
  });
});

describe("the admin proxy's config", () => {
  const env = { WAKE_URL: "https://litellm.urbanflow.co/healthz", ADMIN_GROUP_ID: GROUP };

  it("starts closed without LITELLM_URL", () => {
    expect(parseConfig("admin", env)).toMatchObject({
      upstream: undefined,
      port: 8080,
      maxBodyBytes: 10 * 1024 * 1024,
    });
  });

  it("forwards to LITELLM_URL when set", () => {
    expect(parseConfig("admin", { ...env, LITELLM_URL: "http://uf-litellm-nonprod-hk-api:4000" }).upstream).toBe(
      "http://uf-litellm-nonprod-hk-api:4000",
    );
  });

  it("refuses to start with the master key in its environment", () => {
    expect(() => parseConfig("admin", { ...env, LITELLM_MASTER_KEY: "sk-x" })).toThrow(/must not reach/);
  });

  it.each([
    ["WAKE_URL", "http://litellm.urbanflow.co/healthz"],
    ["ADMIN_GROUP_ID", "developers"],
    ["LITELLM_URL", "http://litellm:4000/ui"],
  ])("refuses %s = %j", (name, value) => {
    expect(() => parseConfig("admin", { ...env, [name]: value })).toThrow(name);
  });
});
