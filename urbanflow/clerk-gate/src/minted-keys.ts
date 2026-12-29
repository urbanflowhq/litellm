import { createHash } from "node:crypto";
import type { Verdict, Verify } from "./auth.ts";
import type { GateConfig } from "./config.ts";

// A LiteLLM virtual key, minted in the admin dashboard. A Clerk token never matches: it holds dots.
const MINTED_KEY = /^Bearer (sk-[A-Za-z0-9_-]{16,200})$/;
// How long a key LiteLLM accepted is not looked up again. LiteLLM still checks the key on every forwarded request.
const ACCEPTED_MS = 60_000;
const MAX_REMEMBERED = 1000;
// Lookups at once, so a flood of made-up keys cannot take LiteLLM's database connections.
const MAX_LOOKUPS = 16;
const LOOKUP_TIMEOUT_MS = 5000;

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * Accepts keys minted in LiteLLM next to Clerk tokens, which go to `clerk`. LiteLLM is asked about a key before the
 * gate reads the request's body, so a made-up key gets no further than a lookup. The master key and the gate's own key
 * are refused here: LiteLLM would accept both.
 */
export function withMintedKeys(
  clerk: Verify,
  config: Pick<GateConfig, "upstream" | "upstreamKey" | "masterKeyHash">,
  now: () => number = Date.now,
): Verify {
  const refused = new Set([config.masterKeyHash, sha256(config.upstreamKey)]);
  const accepted = new Map<string, number>();
  let lookups = 0;

  async function lookUp(key: string): Promise<Verdict["kind"]> {
    if (lookups >= MAX_LOOKUPS) return "unavailable";
    lookups += 1;
    try {
      const response = await fetch(`${config.upstream}/v1/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        redirect: "manual",
      });
      await response.arrayBuffer();
      if (response.ok) return "accepted";
      return response.status >= 500 ? "unavailable" : "invalid";
    } catch {
      return "unavailable";
    } finally {
      lookups -= 1;
    }
  }

  return async (authorization) => {
    const key = MINTED_KEY.exec(authorization ?? "")?.[1];
    if (key === undefined) return clerk(authorization);
    const hash = sha256(key);
    if (refused.has(hash)) return { kind: "invalid", reason: "a key of the deployment" };
    const at = accepted.get(hash);
    if (at === undefined || now() - at >= ACCEPTED_MS) {
      const kind = await lookUp(key);
      if (kind === "invalid") accepted.delete(hash);
      if (kind === "invalid") return { kind, reason: "LiteLLM refused the key" };
      if (kind === "unavailable") return { kind, reason: "LiteLLM did not answer the key lookup" };
      if (accepted.size >= MAX_REMEMBERED) accepted.clear();
      accepted.set(hash, now());
    }
    return { kind: "accepted", caller: { type: "key", key, id: hash.slice(0, 12) } };
  };
}
