# urbanflow deployment

This directory holds everything urbanflow adds to its LiteLLM fork, so that syncing with upstream never conflicts. It runs LiteLLM on Azure nonprod for urbanflow's desktop app and the harness inside it, which call it with Clerk OAuth access tokens. The only file outside it is `.github/workflows/urbanflow-deploy.yml`.

## What runs where

Everything lives in the resource group `uf-litellm-nonprod`, which the hub (`urbanflow-iac`) vends together with the deploy identity and the two runtime identities. The Pulumi program in `infra/` creates the rest.

One Container App, `uf-litellm-nonprod-jp-api`, runs three containers in each replica, and clients reach it at `https://litellm.urbanflow.co`. `gate` is built from `clerk-gate/`, and it is the only container that ingress reaches. `bootstrap` runs the same image with another command, has no port, and is the only container besides LiteLLM that holds the master key. `litellm` is the published LiteLLM image pinned by digest in `infra/image.ts`, and it listens on port 4000, which ingress never publishes. The gate reaches it over the replica's loopback interface. The app never runs more than one replica. `litellm:minReplicas` is 1 in nonprod, which the operator chose on 2026-12-09, so one replica stays warm. Billed at the idle rate that costs about $35 a month, and about $118 if LiteLLM's background work keeps it above the idle threshold. At 0 the app scales to zero after 5 idle minutes, and the next request waits about a minute on Azure for the images to be pulled and LiteLLM to start.

LiteLLM keeps its spend logs and end-user budgets in a Burstable B1ms Postgres Flexible Server, with a password that Pulumi generates. The server has no public endpoint, and the app reaches it over a private network. It calls an Azure AI Foundry account in eastus2 as the hub's `uf-litellm-nonprod-app` identity, with no key. `infra/models.ts` lists the Foundry deployments, which are `deepseek-v4-flash`, `kimi-k3.1-pro`, and `gpt-oss-120b`. All three are sold by Azure, so the startup credits pay for them. Azure grants this subscription no quota for its GPT models, so GPT is offered only with an OpenAI key. Claude on Foundry is billed through the Marketplace and is not covered, so Claude is offered only with an Anthropic key.

`infra/models.ts` defines three keyed providers: `anthropic`, which offers `claude-sonnet-5-5` and `claude-haiku-5-5` with the secret `ANTHROPIC_API_KEY`, `openai`, which offers `gpt-6-luna` and `gpt-6.1-sol` with the secret `OPENAI_API_KEY`, and `gemini`, which offers `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen` and `gemini-3.8-flash` with the secret `GEMINI_API_KEY`. The Gemini key belongs to the GCP project `urbanflow-gcp`, so its usage bills to that project's billing account. The deploy offers a provider when the stack file lists it in `litellm:keyedProviders` and the `nonprod` GitHub environment of this repo has its secret. Until it does, the deploy fails and its error names that secret and that environment. A provider listed without its key always fails the deploy, so a lost secret never silently removes models that clients use. To stop serving a provider, remove it from the list.

Every model is listed by name, spelled as LiteLLM's cost map spells it, because LiteLLM writes no spend for a model it cannot price. LiteLLM also refuses any model it has no price for (`block_requests_for_models_without_pricing`) and refuses a request when it cannot read back the current spend (`fail_closed_budget_enforcement`).

## Network

The registry and the log workspace are in southeastasia. Everything on the network is in japaneast. southeastasia refuses new Burstable Postgres servers on this subscription (`SkuNotAvailable` since 2026-12-08, support request open). eastasia has Burstable, but Anthropic and OpenAI don't serve Hong Kong: Anthropic answered the first real call with 403 `Request not allowed`. `LOCATION` in `infra/litellm.ts` sets that region, and the names of the network, the environment, the app and the server carry its code (`jp` for japaneast, `hk` for eastasia, `sg` for southeastasia), so the old and new sets never share a name. The database starts empty in the new region.

To move, delete the old region's Container Apps, environment and Postgres server by hand first (`az containerapp delete`, `az containerapp env delete`, `az postgres flexible-server delete`). Pulumi replaces the network's resources delete-first, and on 2026-12-08 it deleted each old subnet before what used it, the environment and the server, which Azure refused with `InUseSubnetCannotBeDeleted`. Take `customDomain` out of the stack file for the move: Azure accepts the host on the new app only once the hub's CNAME points at it. Then update the hub's CNAME, add `customDomain` back with `bound: false`, and set `bound: true` after that run issues the certificate. A run can also stop on a 409 `Conflict` while Azure is still removing the old network's DNS zone link. Rerun it.

The virtual network `uf-litellm-nonprod-jp-vnet` holds 10.10.0.0/24 and two subnets. The `environment` subnet, 10.10.0.0/27, is delegated to `Microsoft.App/environments` and holds the Container Apps environment, which runs the Consumption workload profile. The `database` subnet, 10.10.0.32/28, is delegated to `Microsoft.DBforPostgreSQL/flexibleServers` and holds the Postgres server, which has public access disabled and no firewall rule. The private DNS zone `uf-litellm-nonprod-pg.private.postgres.database.azure.com` is linked to the network, so the server's name resolves to its private address from inside it. The rest of the /24 is free.

Both subnets are the smallest Azure allows, and neither can grow once something runs in it. Microsoft Learn's [Container Apps virtual network page](https://learn.microsoft.com/en-us/azure/container-apps/custom-virtual-networks) (updated 2026-05-19) asks a workload profiles environment for a /27 delegated to `Microsoft.App/environments`, where a consumption-only environment needs an undelegated /23. A /27 holds 90 Consumption replicas, and the app runs one. The page also says that an external environment receives its inbound traffic on the infrastructure's public IP rather than through the subnet, so the environment is not internal and the gate keeps its public address. The [Postgres private access page](https://learn.microsoft.com/en-us/azure/postgresql/network/concepts-networking-private) (updated 2026-09-06) asks for a /28 and a zone name that ends in `.postgres.database.azure.com`.

Azure puts the environment's load balancer and two static public IPs, one for ingress and one for egress, in a resource group of its own whose name starts with `ME_`. They are billed outside `uf-litellm-nonprod`, so the hub's budget for that group does not count them. Azure copies the environment's tags onto them.

LiteLLM connects with `sslmode=verify-full` and names the image's CA bundle as `sslrootcert`. The bundle holds DigiCert Global Root G2 and Microsoft RSA Root CA 2017, the roots that the [TLS page](https://learn.microsoft.com/en-us/azure/postgresql/security/security-tls) (updated 2026-07-16) names. With `sslmode` alone, LiteLLM takes its migration lock over a connection that checks no certificate. The host is the server's own name, `uf-litellm-nonprod-jp-pg.postgres.database.azure.com`, which the certificate covers and which resolves through the private zone.

## What the gate checks

LiteLLM's own JWT auth needs an Enterprise licence, so `clerk-gate` checks Clerk OAuth access tokens in front of it, the same way the data platform's Clerk door does. A request passes only if its bearer token meets all of these.

- The JWS header `typ` is `at+jwt`, so Clerk session tokens and JWT-template tokens are refused.
- It is signed with RS256 by a key from `https://clerk.urbanflow.co/.well-known/jwks.json`.
- `iss` is `https://clerk.urbanflow.co`.
- `aud` is `https://litellm.urbanflow.co`, or is a list that holds it, compared byte for byte.
- `exp`, `iss`, `aud`, `sub`, and `client_id` are present, and `exp` has not passed by more than 60 seconds.
- `sub` is a Clerk user ID, `user_` followed by letters and digits.

Any other token, unless it is a [minted key](#minted-keys), gets a 401 with `WWW-Authenticate: Bearer resource_metadata="https://litellm.urbanflow.co/.well-known/oauth-protected-resource"`. That URL serves the RFC 9728 metadata, which names the resource and the Clerk instance as its authorization server. When the gate cannot fetch Clerk's keys it answers 503 with `retry-after` instead, because the token may be fine.

The gate accepts a token from any OAuth application on the Clerk instance and logs its `client_id` with each request. The operator chose on 2026-12-08 not to pin the application yet. Until a pin is added, any OAuth application on the instance that may request `resource=https://litellm.urbanflow.co` can spend the budgets below.

Nonprod trusts Clerk's production instance, `clerk.urbanflow.co`, which the operator chose on 2026-12-08.

## Minted keys

The gate also accepts keys minted in LiteLLM, for scripts and tools that cannot sign in with Clerk. To mint one, open the [admin dashboard](#admin-dashboard), create a virtual key, and put your name in its alias, because everyone shares one dashboard login. Use it as the API key of any OpenAI SDK, with the base URL `https://litellm.urbanflow.co/v1`. The routes and body fields are the ones below.

`litellm:mintedKeys` in the stack file sets the limits, and `infra/key_policy.py` applies them when a key is minted, edited or regenerated:

| Limit | If left blank | Most allowed |
| --- | --- | --- |
| Budget per 30 days | 50 USD | 200 USD |
| Expiry | 365 days | 365 days |
| Tokens or requests per minute | none | none |

A minted key spends its own budget, which does not count towards the gate key's shared cap, and its requests name no end user. It may have 32 requests in flight at once (`MAX_IN_FLIGHT_PER_KEY`). The limits do not change keys minted before them until someone edits those keys.

The gate asks LiteLLM about a key before it reads the request's body, and remembers a yes for a minute. LiteLLM still checks the key on every request, so a deleted key stops at once. The gate refuses the master key, which it knows only by its SHA-256, and its own key.

LiteLLM's `upperbound_key_generate_params` is not used, because it would also refuse the gate key's budget and give that key an expiry.

## What the gate forwards

The gate forwards these routes and answers 404 to everything else, including every management route, the admin UI, and `/v1/messages`. `clerk-gate/src/routes.ts` is the whole list.

| Method | Path |
| --- | --- |
| POST | `/v1/chat/completions`, `/chat/completions` |
| POST | `/v1/responses`, `/responses` |
| POST | `/v1/embeddings`, `/embeddings` |
| POST | `/v1/images/generations` |
| GET | `/v1/models`, `/models` |

Each POST route has a list of the body fields it accepts, and a body with any other field gets a 400 that names it. `model` must name one model, because LiteLLM sends a comma-separated name to every model in it while holding back the budget of one. The lists hold the documented OpenAI request parameters that a client needs for generation, tool calling, structured output, and streaming with usage. They leave out every field that names the end user, keeps state at the provider, buys a priced tier or a provider-side tool, or is one of LiteLLM's own controls, such as `custom_llm_provider`, `fallbacks`, `metadata`, `user`, `background`, and `previous_response_id`. Tools must be `function` or `custom` tools. The gate sets `store` to false on responses, caps `n` at 1, and forwards `max_tokens`, `max_completion_tokens`, and `max_output_tokens` unchanged, so it sets no cap on output of its own. A client that names none gets the provider's default, which for these models is the model's maximum. Before each request, LiteLLM holds back from the budgets the price of the requested output tokens, or of the model's maximum if that is smaller, or of 16,384 tokens when the client names none. After the reply it charges the real cost. A request whose hold is more than the budget left gets 422, so the budgets bound what output costs.

To generate an image, send `model` and a text `prompt` to `POST /v1/images/generations` with the same Clerk access token. Choose `gemini-nano-banana-2.1` for the existing Gemini provider or `gpt-image-2` for the existing OpenAI provider. The gate generates one image per request at the provider defaults. The image is returned as base64 in `data[0].b64_json`.

For a Clerk token, the Clerk user ID is the only end user LiteLLM sees. The gate sets it in the `x-litellm-customer-id` header, which LiteLLM reads before anything else, and as `user` in the body where the provider accepts that field. Image generation uses the header because Gemini rejects a body `user`. It forwards no client header except `accept`, and it drops the query string. A Clerk user may have 4 requests in flight at once, and a body may be 2 MiB. A request stays in flight until LiteLLM has answered in full: when a client hangs up, the gate keeps reading the answer for up to 5 minutes, so LiteLLM bills all of it and a client cannot start more provider calls by hanging up. When LiteLLM answers with a server error, the client gets a fixed error with the `x-litellm-call-id`, and the gate logs LiteLLM's own message.

## Budgets

Each Clerk user gets the limits in `litellm:endUserBudget`. The nonprod stack sets the individual spend cap to `unlimited` and limits each user to 30 requests per minute. The gate's LiteLLM key enforces `litellm:gateKeyBudget`, a shared cap of 1,000 USD per 30 days. LiteLLM returns 422 if a request would exceed that cap.

LiteLLM has no config setting for the budget row or for a restricted key, so the `bootstrap` container creates both through LiteLLM's admin API, then checks them every 5 minutes. It puts back the budget's `max_budget`, `budget_duration`, and `rpm_limit`, and the key's `allowed_routes`, `models`, `max_budget`, and `budget_duration`, and leaves every other field as it finds it. The gate's key may call inference routes and the configured models only. If the budget row is deleted, users have no budget of their own until the next check recreates it, though the key's ceiling still holds. The bootstrap never deletes a key and never unblocks one, so blocking the gate's key with `/key/block` stops all traffic until it is unblocked. After the gate key's secret is rotated, the old key stays in LiteLLM with its own spend, and an operator may delete it once no revision uses it.

## Traces

LiteLLM sends a trace of each request to SigNoz at `https://observe.urbanflow.co`, as the service `litellm`. A trace shows the route, the model, the tokens, the cost, the time each step took, and the type of any error. `litellm:tracing` in the stack file holds the endpoint. The credential is the secret `SIGNOZ_OTLP_HEADERS` in the `nonprod` GitHub environment, in the form `Authorization=Basic%20<token>`, and `tools/add-app.sh litellm` in `urbanflowhq/observability` creates it. While `litellm:tracing` is set, a deploy without that secret fails. To stop sending traces, remove `litellm:tracing`.

Everyone who can sign in to SigNoz can read these traces, so `infra/trace_export.py` sends only the fields it lists. Prompts, answers, Clerk user IDs, keys, client addresses, and error messages stay in the gateway. To look up a failed request, search the gate's log in Azure for the trace's `litellm.call_id`. When SigNoz is down, LiteLLM drops the traces and keeps serving requests.

## Admin dashboard

LiteLLM's admin UI is at `https://litellm-admin.urbanflow.co/ui/`, for members of `uf-developers`. A request passes three checks before it reaches LiteLLM's data:

1. **Microsoft sign-in.** The second Container App, `uf-litellm-nonprod-jp-admin`, runs Easy Auth with the hub's sign-in app `uf-litellm-nonprod-signin`. The app signs in with the app identity's federated credential, so it holds no client secret. Every path redirects to sign-in, and no path is excluded. Pulumi protects the auth config, so it cannot be removed or replaced while the app serves.
2. **The developers group.** The app runs the gate image as `main.js admin`. That proxy reads the `groups` claims of `X-MS-CLIENT-PRINCIPAL`, which only Easy Auth sets, and admits only `uf-developers`. A missing or malformed principal, another group, or a token with too many groups to list them (group overage) gets 403. Microsoft does not document a group restriction for Easy Auth itself, so the proxy makes this check, as sg-energy-twin's server does.
3. **LiteLLM's own login.** The user name is `admin`, and the password is the generated Container App secret `ui-password`. To read it, run `az containerapp secret show -g uf-litellm-nonprod -n uf-litellm-nonprod-jp-api --secret-name ui-password --query value -o tsv`. The master key never leaves the bootstrap and LiteLLM containers.

The proxy forwards to `http://uf-litellm-nonprod-jp-api:4000`. That is LiteLLM's port, opened inside the Container Apps environment only, as an `additionalPortMappings` entry with `external: false`. The gate forwards none of the UI's routes, and the deploy workflow checks that `/ui/` and `/key/generate` answer 404 on the gate's host. The proxy removes Easy Auth's headers and cookies before forwarding, and keeps LiteLLM's redirects on the admin host.

The proxy forwards nothing until a deploy finds Easy Auth live on the admin app. `infra/admin-auth.ts` checks the config the run applies, and the config Azure enforces now. The run that creates the app therefore deploys the proxy closed: it answers 503 to every request, and the stack output `adminForwarding` is false. The next run finds the auth config in place and opens the proxy. After each run, the workflow requests `/`, `/ui/`, `/key/generate` and `/healthz` with no session and a forged principal naming the developers group, and requires a redirect to Microsoft sign-in for each.

LiteLLM's internal port is plain TCP, and traffic on it does not wake an app that has scaled to zero. When LiteLLM does not answer, the proxy requests the gate's public `/healthz` to start the app, then waits up to 150 seconds for LiteLLM's liveness check. If LiteLLM is still not up, it answers 503 with `Retry-After: 30`.

## Getting a token

The desktop app signs in with OAuth 2.1 and PKCE against `https://clerk.urbanflow.co`, through a Clerk OAuth application that may request the resource `https://litellm.urbanflow.co`. It sends that exact string as the RFC 8707 `resource` parameter, so Clerk puts it in the token's `aud`, and it calls the same URL. The token lasts 24 hours. An OpenAI SDK works when its base URL is `https://litellm.urbanflow.co/v1` and its API key is the access token.

```ts
const client = new OpenAI({ baseURL: "https://litellm.urbanflow.co/v1", apiKey: accessToken });
const stream = await client.chat.completions.create({
  model: "gpt-6-luna",
  stream: true,
  stream_options: { include_usage: true },
  messages: [{ role: "user", content: "Hello" }],
});
```

A 401 means the token was refused, a 400 names a body field the gate does not accept, a 422 means a budget is spent, and a 429 means too many requests are in flight.

## First deploy

The hub's vending stack applied on 2026-12-08. It created the resource group, the deploy identity, the runtime identities with their roles, the state container, and the Key Vault key, and the workflow and the stack file hold the IDs it returned. The subscription also needs every resource provider this program uses. The hub's `stacks/bootstrap/resource-providers.ts` lists them, `Microsoft.CognitiveServices` and `Microsoft.Network` among them, so check they are registered before the first run.

1. Create the `nonprod` GitHub environment in this repo with the hub's `stacks/bootstrap/github-environments.ts`, so that only `main` can use it. Add the secret of each provider in `litellm:keyedProviders` to it (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`), because every run that runs the program needs the key of each provider in `litellm:keyedProviders`.
2. Run the workflow on `main`. The first run creates the Pulumi stack, uploads the stack file with its `secretsprovider` and `encryptedkey` lines as an artifact, and stops. Commit that file.
3. The next run finds no registry in the stack's outputs, so it passes `registryOnly` and creates everything except the app. Its outputs `appFqdn` and `customDomainVerificationId` are the values the DNS records need.
4. Open a hub PR that adds two records to `catalog/dns.yaml`, a CNAME from `litellm.urbanflow.co` to `appFqdn` and a TXT `asuid.litellm.urbanflow.co` holding `customDomainVerificationId`, and wait for it to apply. Azure checks both records when the host name is added to the app.
5. Run the workflow again with `customDomain.bound` false. It pushes the gate image, creates the app with the host name unbound, and creates its managed certificate.
6. Set `customDomain.bound` to true in the stack file and run the workflow again. It binds the host name to the certificate, then checks from outside that `/healthz` is 200, the metadata is served, `/v1/models` is 401 with its `WWW-Authenticate`, and `/key/generate` is 404.
7. Configure the Clerk OAuth application so that it may request `resource=https://litellm.urbanflow.co`.

Pull requests run the checks only. To preview a change against Azure, run the workflow by hand on `main` with the preview box ticked.

## Open operator decisions

These are not part of this deployment yet. LiteLLM signs in to Postgres as the server's admin with a password. A non-admin role and Entra sign-in, which the fork supports as `AZURE_POSTGRESQL_AUTH`, wait for an operator decision. So does pinning the accepted OAuth applications.

## Checking a change locally

`npm ci && npm test` in `clerk-gate/` and in `infra/` run the unit tests. `clerk-gate/e2e/run.sh` needs Docker. It starts the gate, the bootstrap, the pinned LiteLLM image, Postgres, and a static key set in place of Clerk. It checks completions, streaming with usage, tool calling, a stateless responses call, every token refusal, the metadata, the 404s, the refused body fields, an unpriced model, the Clerk user ID in the spend log, one user's budget and then the gate key's ceiling running out, the bootstrap undoing a change to the key, that the gate holds no master key, and the 503 while the key set is down.
