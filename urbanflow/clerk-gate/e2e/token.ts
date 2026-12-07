// Stands in for Clerk in the compose stack. `keys <dir>` writes a fresh key pair. `mint <dir> <claims> [typ]` prints
// an OAuth access token signed with it: <claims> is JSON laid over the issuer, resource, client and subject that
// run.sh passes in the TOKEN_* variables, and a null claim is left out.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, exportPKCS8, generateKeyPair, importPKCS8, SignJWT } from "jose";

const KID = "e2e";
const [command, dir, claims = "{}", typ = "at+jwt"] = process.argv.slice(2);
if (dir === undefined) throw new Error("usage: token.ts keys <dir> | mint <dir> [claims-json] [typ]");

if (command === "keys") {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  mkdirSync(join(dir, ".well-known"), { recursive: true });
  writeFileSync(
    join(dir, ".well-known", "jwks.json"),
    JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" }] }),
  );
  writeFileSync(join(dir, "private.pem"), await exportPKCS8(privateKey), { mode: 0o600 });
} else if (command === "mint") {
  const key = await importPKCS8(readFileSync(join(dir, "private.pem"), "utf8"), "RS256");
  const now = Math.floor(Date.now() / 1000);
  const payload = Object.fromEntries(
    Object.entries({
      iss: process.env.TOKEN_ISSUER,
      aud: process.env.TOKEN_RESOURCE,
      client_id: process.env.TOKEN_CLIENT_ID,
      iat: now,
      exp: now + 600,
      ...JSON.parse(claims),
    }).filter(([, value]) => value !== null),
  );
  process.stdout.write(await new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: KID, typ }).sign(key));
} else {
  throw new Error(`unknown command ${command}`);
}
