import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { GateConfig } from "./config.ts";

// Clerk OAuth access tokens, checked as the data platform's Clerk door checks them (RFC 9068).
const TOKEN_TYPE = "at+jwt";
const CLOCK_LEEWAY_SECONDS = 60;
// The subject is written into a request header and into LiteLLM's end-user tables.
const CLERK_USER = /^user_[A-Za-z0-9]+$/;
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

/** Who a request is billed to: a Clerk user, on the gate's key, or a key minted in LiteLLM, on its own budget. */
export type Caller =
  | { type: "user"; sub: string; clientId: string }
  /** `id` starts the key's SHA-256, the name LiteLLM stores it under. It is safe to log. */
  | { type: "key"; key: string; id: string };

/**
 * `invalid` is the token's fault and answers 401. `unavailable` means the key set could not be read, which says
 * nothing about the token, so it answers 503. `reason` is for the gate's own log only.
 */
export type Verdict =
  | { kind: "accepted"; caller: Caller }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string };
export type Verify = (authorization: string | undefined) => Promise<Verdict>;

class KeysUnavailable extends Error {}

/** A lookup that does not match the token is the token's fault. Anything else the remote set throws is ours. */
function distinguishOutages(remote: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await remote(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSMultipleMatchingKeys) throw error;
      throw new KeysUnavailable(error instanceof Error ? error.message : "key set unavailable", { cause: error });
    }
  };
}

const invalid = (reason: string): Verdict => ({ kind: "invalid", reason });

export function createVerifier(
  config: Pick<GateConfig, "issuer" | "resourceUrl">,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${config.issuer}/.well-known/jwks.json`)),
): Verify {
  const getKey = distinguishOutages(keys);
  return async (authorization) => {
    const token = BEARER.exec(authorization ?? "")?.[1];
    if (token === undefined) return invalid("no bearer token");
    try {
      const { payload } = await jwtVerify(token, getKey, {
        typ: TOKEN_TYPE,
        algorithms: ["RS256"],
        issuer: config.issuer,
        audience: config.resourceUrl,
        clockTolerance: CLOCK_LEEWAY_SECONDS,
        requiredClaims: ["exp", "iss", "aud", "sub", "client_id"],
      });
      const { sub, client_id: clientId } = payload;
      // Any OAuth application of the instance is accepted for now; the gate logs which one asked.
      if (typeof clientId !== "string" || clientId === "") return invalid("no client_id");
      if (typeof sub !== "string" || !CLERK_USER.test(sub)) return invalid("sub is not a Clerk user");
      return { kind: "accepted", caller: { type: "user", sub, clientId } };
    } catch (error) {
      if (error instanceof KeysUnavailable) return { kind: "unavailable", reason: error.message };
      return invalid(error instanceof errors.JOSEError ? error.code : "malformed token");
    }
  };
}
