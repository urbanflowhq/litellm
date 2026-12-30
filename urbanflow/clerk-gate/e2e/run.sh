#!/usr/bin/env bash
# End-to-end check of the gate and the bootstrap in front of the pinned LiteLLM image. Needs docker and Node 22.18 or
# later, and `npm ci` in urbanflow/clerk-gate. Leaves the stack up with KEEP=1.
set -euo pipefail
cd "$(dirname "$0")"

RUN=.run
GATE=http://127.0.0.1:${GATE_PORT:-18080}
LITELLM=http://127.0.0.1:${LITELLM_PORT:-14000}
export TOKEN_ISSUER=http://issuer:8080 TOKEN_RESOURCE=https://litellm.e2e.example TOKEN_CLIENT_ID=c6sXVEcUFjdsJ2am

rm -rf "$RUN" && mkdir -p "$RUN/issuer"
node token.ts keys "$RUN/issuer"
{
  echo "DB_PASSWORD=$(openssl rand -hex 16)"
  echo "LITELLM_MASTER_KEY=sk-$(openssl rand -hex 24)"
  echo "LITELLM_SALT_KEY=sk-$(openssl rand -hex 24)"
  echo "GATE_KEY=sk-$(openssl rand -hex 24)"
  echo "RESOURCE_URL=$TOKEN_RESOURCE"
  node litellm-config.ts "$RUN"
} > "$RUN/env"
set -a && . "$RUN/env" && set +a
sha256() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
{
  echo "MASTER_KEY_SHA256=$(sha256 "$LITELLM_MASTER_KEY")"
  echo "GATE_KEY_SHA256=$(sha256 "$GATE_KEY")"
} >> "$RUN/env"

compose() { docker compose --env-file "$RUN/env" "$@"; }
[ -n "${KEEP:-}" ] || trap 'compose down --volumes --timeout 2 >/dev/null 2>&1' EXIT
compose up --build --detach --quiet-pull 2>&1 | tail -n 3

echo "waiting for the gate to report ready (LiteLLM migrates the database, then the bootstrap creates the key)"
for _ in $(seq 150); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$GATE/healthz")" = 200 ] && break
  read -r -t 2 < <(tail -f /dev/null) || true
done

token() { node token.ts mint "$RUN/issuer" "{\"sub\":\"$1\"${2:+,$2}}" "${3:-at+jwt}"; }
sql() { compose exec -T db psql -U litellm -d litellm -At -c "$1"; }
# LiteLLM's admin API, called from inside the bootstrap container, the only one holding the master key.
admin() {
  compose exec -T bootstrap node -e '
    const [path, body] = process.argv.slice(1);
    fetch(process.env.LITELLM_URL + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + process.env.LITELLM_MASTER_KEY, "content-type": "application/json" },
      ...(body ? { body } : {}),
    }).then((r) => r.text()).then((t) => process.stdout.write(t));' "$@"
}
fail=0
check() {
  if [ "$2" = "$3" ]; then echo "PASS  $1: $2"; else echo "FAIL  $1: got '$2', want '$3'"; fail=1; fi
}
# Evaluates a JavaScript expression over stdin parsed as JSON, which it names d.
json() { node -pe "const d = JSON.parse(require('node:fs').readFileSync(0, 'utf8')); $1"; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
post() {
  local sub=$1 path=$2 body=$3
  shift 3
  curl -s "$GATE$path" -H "Authorization: Bearer $(token "$sub")" -H 'content-type: application/json' -d "$body" "$@"
}
MESSAGES='"messages":[{"role":"user","content":"hello"}]'
HASH=$(printf %s "$GATE_KEY" | sha256sum | cut -d' ' -f1)

check "gate health" "$(status "$GATE/healthz")" 200

echo; echo "== a valid access token gets a completion"
reply=$(post user_alice /v1/chat/completions "{\"model\":\"mock\",$MESSAGES}")
echo "$reply" | cut -c1-220
check "completion text" "$(echo "$reply" | json 'd.choices[0].message.content')" \
  "The gate let this request through to LiteLLM, which answered from its mock."
check "GET /v1/models lists the mock" \
  "$(curl -s "$GATE/v1/models" -H "Authorization: Bearer $(token user_alice)" | json 'd.data.some((m) => m.id === "mock")')" true

echo; echo "== streaming arrives as separate events, each stamped with its arrival time, with usage"
post user_alice /v1/chat/completions \
  "{\"model\":\"mock\",\"stream\":true,\"stream_options\":{\"include_usage\":true},$MESSAGES}" -N \
  | tee "$RUN/stream.raw" \
  | while IFS= read -r line; do
      if [ -n "$line" ]; then printf '%s  %s\n' "$(date +%S.%N | cut -c1-9)" "${line:0:150}"; fi
    done \
  > "$RUN/stream"
head -n 3 "$RUN/stream"; echo "..."; tail -n 3 "$RUN/stream"
check "stream ends with [DONE]" "$(tail -n 1 "$RUN/stream" | grep -c 'data: \[DONE\]')" 1
events=$(grep -c 'chat.completion.chunk' "$RUN/stream")
check "more than one chunk event" "$([ "$events" -gt 1 ] && echo yes)" yes
check "a usage chunk arrives" "$(grep -c '"choices":\[\],"usage":{' "$RUN/stream.raw")" 1

echo; echo "== OpenAI SDK tool calling passes the gate"
TOOLS='"tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}],"tool_choice":"auto","parallel_tool_calls":true'
reply=$(post user_alice /v1/chat/completions "{\"model\":\"mock-tools\",$TOOLS,\"reasoning_effort\":\"low\",$MESSAGES}")
echo "$reply" | cut -c1-300
check "tool call name" "$(echo "$reply" | json 'd.choices[0].message.tool_calls[0].function.name')" get_weather
check "tool call arguments" "$(echo "$reply" | json 'd.choices[0].message.tool_calls[0].function.arguments')" '{"city":"Singapore"}'

echo; echo "== a stateless responses call is served"
reply=$(post user_alice /v1/responses "{\"model\":\"mock\",\"input\":\"hello\",\"reasoning\":{\"effort\":\"low\"}}")
check "responses" "$(echo "$reply" | json 'd.object + " " + d.status')" "response completed"

echo; echo "== the protected resource metadata names the resource byte for byte"
meta=$(curl -s "$GATE/.well-known/oauth-protected-resource")
echo "$meta"
check "resource" "$(echo "$meta" | json 'd.resource')" "$TOKEN_RESOURCE"
check "authorization server" "$(echo "$meta" | json 'd.authorization_servers[0]')" "$TOKEN_ISSUER"

echo; echo "== refused at the gate with 401 and a pointer to the metadata"
www() {
  curl -s -o /dev/null -D - "$GATE/v1/models" "$@" | tr -d '\r' \
    | awk -v IGNORECASE=1 '/^HTTP\//{s=$2} /^www-authenticate:/{sub(/^[^:]*: /,""); w=$0} END{print s" "w}'
}
WANT="401 Bearer resource_metadata=\"$TOKEN_RESOURCE/.well-known/oauth-protected-resource\""
check "no token" "$(www)" "$WANT"
check "wrong typ (a session token's JWT)" "$(www -H "Authorization: Bearer $(token user_alice '' JWT)")" "$WANT"
check "wrong aud" "$(www -H "Authorization: Bearer $(token user_alice '"aud":"https://evil.example"')")" "$WANT"
check "aud with a trailing slash" "$(www -H "Authorization: Bearer $(token user_alice "\"aud\":\"$TOKEN_RESOURCE/\"")")" "$WANT"
check "no client_id" "$(www -H "Authorization: Bearer $(token user_alice '"client_id":null')")" "$WANT"
check "non-user sub" "$(www -H "Authorization: Bearer $(token org_2abc)")" "$WANT"
check "expired" "$(www -H "Authorization: Bearer $(token user_alice "\"exp\":$(($(date +%s) - 120))")")" "$WANT"
check "wrong issuer" "$(www -H "Authorization: Bearer $(token user_alice '"iss":"http://evil:8080"')")" "$WANT"
check "the gate's own LiteLLM key as a token" "$(www -H "Authorization: Bearer $GATE_KEY")" "$WANT"
check "another client_id is accepted" \
  "$(status "$GATE/v1/models" -H "Authorization: Bearer $(token user_alice '"client_id":"another-app"')")" 200

echo; echo "== management routes and /v1/messages through the gate are 404, with a valid token"
for route in "POST /key/generate" "GET /key/info" "POST /user/new" "POST /budget/new" "GET /spend/logs" "GET /ui/" \
  "GET /health/readiness" "POST /v1/messages" "POST /messages" "POST /v1/chat/completions/../../key/generate"; do
  check "$route" "$(status -X "${route%% *}" --path-as-is "$GATE${route#* }" \
    -H "Authorization: Bearer $(token user_alice)" -H 'content-type: application/json' -d '{}')" 404
done
echo "   the same routes exist on LiteLLM itself, which the deployed app does not publish:"
check "POST /key/generate direct, master key" "$(status "$LITELLM/key/generate" \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'content-type: application/json' -d '{"duration":"1m"}')" 200
check "POST /key/generate direct, the gate's key" "$(status "$LITELLM/key/generate" \
  -H "Authorization: Bearer $GATE_KEY" -H 'content-type: application/json' -d '{"duration":"1m"}')" 403

echo; echo "== body fields that never reach LiteLLM"
for field in '"custom_llm_provider":"openai"' '"num_retries":9' '"metadata":{"tags":["x"]}' '"user":"mallory"' \
  '"model":"mock,mock,mock"'; do
  reply=$(post user_alice /v1/chat/completions "{\"model\":\"mock\",$MESSAGES,$field}")
  check "chat $field" "$(echo "$reply" | json 'd.error.type + " " + d.error.code')" "clerk_gate 400"
done
for field in '"background":true' '"previous_response_id":"resp_1"' '"conversation":"conv_1"'; do
  reply=$(post user_alice /v1/responses "{\"model\":\"mock\",\"input\":\"hi\",$field}")
  check "responses $field" "$(echo "$reply" | json 'd.error.type + " " + d.error.code')" "clerk_gate 400"
done

echo; echo "== an unpriced model is refused, and so is one the key does not list"
reply=$(post user_alice /v1/chat/completions "{\"model\":\"unpriced\",$MESSAGES}")
echo "$reply" | cut -c1-220; echo
check "unpriced model" "$(post user_alice /v1/chat/completions "{\"model\":\"unpriced\",$MESSAGES}" -o /dev/null -w '%{http_code}')" 403
reply=$(post user_alice /v1/chat/completions "{\"model\":\"gpt-4o\",$MESSAGES}")
echo "$reply" | cut -c1-220; echo
check "unlisted model" "$(echo "$reply" | json 'd.error.code')" 403
echo "   LiteLLM prices every model the deployment serves:"
info=$(admin /model/info)
for model in ${DEPLOYED_MODELS//,/ }; do
  check "$model priced" "$(echo "$info" | json "d.data.some((m) => m.model_name === '$model' && m.model_info.input_cost_per_token > 0 && (m.model_info.output_cost_per_token > 0 || m.model_info.output_cost_per_image_token > 0))")" true
done

echo; echo "== both image models produce an image through the authenticated gateway"
for model in gemini-nano-banana-2.1 gpt-image-2; do
  body="{\"model\":\"$model\",\"prompt\":\"Draw a blue square.\"}"
  reply=$(post user_image /v1/images/generations "$body" -H 'x-litellm-customer-id: mallory')
  check "$model returned a PNG" "$(echo "$reply" | json 'd.data?.length === 1 && Buffer.from(d.data[0].b64_json, "base64").subarray(0, 8).toString("hex") === "89504e470d0a1a0a"')" true
  if [ "$(echo "$reply" | json 'Boolean(d.error)')" = true ]; then echo "$reply"; fi
done

echo; echo "== the end user is the token's sub, whatever the client claims"
post user_bob /v1/chat/completions "{\"model\":\"mock\",$MESSAGES}" \
  -H 'x-litellm-customer-id: mallory' -H 'x-litellm-end-user-id: mallory' >/dev/null
echo "waiting for LiteLLM's spend log batch write"
for _ in $(seq 30); do
  [ "$(sql "select count(distinct end_user || ':' || model_group) from \"LiteLLM_SpendLogs\" where end_user in ('user_bob', 'user_image') and spend > 0")" = 3 ] && break
  read -r -t 2 < <(tail -f /dev/null) || true
done
sql 'select call_type, model_group, end_user, spend from "LiteLLM_SpendLogs" order by "startTime"'
check "spend rows for user_bob" "$(sql "select count(*) from \"LiteLLM_SpendLogs\" where end_user = 'user_bob'")" 1
check "both image requests charged to their Clerk user" \
  "$(sql "select count(distinct model_group) from \"LiteLLM_SpendLogs\" where end_user = 'user_image' and spend > 0")" 2
check "spend rows for mallory" "$(sql "select count(*) from \"LiteLLM_SpendLogs\" where end_user = 'mallory'")" 0
check "spend rows with no end user" "$(sql "select count(*) from \"LiteLLM_SpendLogs\" where coalesce(end_user, '') = ''")" 0
check "spend rows not on the gate's key" \
  "$(sql "select count(*) from \"LiteLLM_SpendLogs\" where api_key <> '$HASH'")" 0
check "served requests that spent nothing" \
  "$(sql "select count(*) from \"LiteLLM_SpendLogs\" where status = 'success' and spend <= 0")" 0

echo; echo "== traces reach the collector without prompts, answers, users, keys or error text"
post user_trace /v1/chat/completions '{"model":"mock","messages":[{"role":"user","content":"planted-prompt"}]}' >/dev/null
post user_trace /v1/chat/completions '{"model":"mock","stream":true,"messages":[{"role":"user","content":"planted-prompt"}]}' >/dev/null
# The stand-in provider quotes the prompt in its error.
post user_trace /v1/images/generations '{"model":"gpt-image-2","prompt":"planted-prompt"}' >/dev/null
traces() { compose exec -T traces wget -qO- http://127.0.0.1:4318/ > "$RUN/traces"; }
for _ in $(seq 20); do
  traces
  grep -aq BadRequestError "$RUN/traces" && break
  read -r -t 1 < <(tail -f /dev/null) || true
done
traced() { if grep -aqF -- "$1" "$RUN/traces"; then echo yes; else echo no; fi; }
for text in "POST /v1/chat/completions" "chat mock" gen_ai.usage.input_tokens litellm.cost.total litellm.call_id \
  http.status_code gpt-image-2 BadRequestError; do
  check "traces hold $text" "$(traced "$text")" yes
done
for text in planted-prompt "answered from its mock" "Unexpected image provider" user_trace user_alice "$HASH" \
  "$GATE_KEY" e2e-image-provider url.full http.url http.target client.address user_agent Traceback; do
  check "traces hold ${text//$GATE_KEY/the gate key}" "$(traced "$text")" no
done

echo; echo "== one user's budget (\$$END_USER_BUDGET_USD) runs out without touching another's"
last=200
for _ in $(seq 12); do
  last=$(post user_carol /v1/chat/completions "{\"model\":\"mock\",$MESSAGES}" -o /dev/null -w '%{http_code}')
  [ "$last" = 200 ] || break
  read -r -t 4 < <(tail -f /dev/null) || true
done
post user_carol /v1/chat/completions "{\"model\":\"mock\",$MESSAGES}" | cut -c1-200; echo
check "user_carol over budget" "$last" 422
check "user_dave still served" \
  "$(post user_dave /v1/chat/completions "{\"model\":\"mock\",$MESSAGES}" -o /dev/null -w '%{http_code}')" 200

echo; echo "== removing the individual cap lets the same user make requests again"
budget_lookup="{\"budgets\":[\"$END_USER_BUDGET_ID\"]}"
budget_before=$(admin /budget/info "$budget_lookup")
export END_USER_BUDGET_USD=unlimited
compose up --detach --no-deps bootstrap
for _ in $(seq 15); do
  budget_after=$(admin /budget/info "$budget_lookup")
  [ "$(echo "$budget_after" | json 'd[0]?.max_budget === null')" = true ] && break
  read -r -t 1 < <(tail -f /dev/null) || true
done
check "individual spend cap removed" "$(echo "$budget_after" | json 'd[0].max_budget')" null
check "individual rate limit preserved" "$(echo "$budget_after" | json 'd[0].rpm_limit')" "$END_USER_RPM"
check "individual budget reset clock preserved" "$(echo "$budget_after" | json 'd[0].budget_reset_at')" \
  "$(echo "$budget_before" | json 'd[0].budget_reset_at')"
for _ in $(seq 40); do
  last=$(post user_carol /v1/chat/completions "{\"model\":\"mock\",$MESSAGES}" -o /dev/null -w '%{http_code}')
  [ "$last" = 200 ] && break
  read -r -t 2 < <(tail -f /dev/null) || true
done
check "user_carol served after clearing the cap" "$last" 200

echo; echo "== the gate's key, read back through the bootstrap container"
key=$(admin "/key/info?key=$HASH")
echo "$key" | json 'd.info' | node -e 'const i=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(JSON.stringify({key_alias:i.key_alias, allowed_routes:i.allowed_routes, max_budget:i.max_budget, budget_duration:i.budget_duration, models:i.models, spend:i.spend}))' 2>/dev/null \
  || echo "$key" | cut -c1-400
check "ceiling" "$(echo "$key" | json 'd.info.max_budget')" "$GATE_KEY_BUDGET_USD"
check "ceiling period" "$(echo "$key" | json 'd.info.budget_duration')" "$GATE_KEY_BUDGET_DURATION"
check "inference routes only" "$(echo "$key" | json 'd.info.allowed_routes.join(",")')" llm_api_routes
check "models" "$(echo "$key" | json 'd.info.models.slice().sort().join(",")')" \
  "$(echo "$GATE_KEY_MODELS" | tr ',' '\n' | sort | paste -sd, -)"
echo "   an operator widens the key by hand; the bootstrap puts it back within one interval:"
admin /key/update "{\"key\":\"$GATE_KEY\",\"max_budget\":1000,\"models\":[]}" >/dev/null
check "widened" "$(admin "/key/info?key=$HASH" | json 'd.info.max_budget')" 1000
for _ in $(seq 15); do
  [ "$(admin "/key/info?key=$HASH" | json 'd.info.max_budget')" = "$GATE_KEY_BUDGET_USD" ] && break
  read -r -t 1 < <(tail -f /dev/null) || true
done
check "ceiling restored" "$(admin "/key/info?key=$HASH" | json 'd.info.max_budget')" "$GATE_KEY_BUDGET_USD"
check "models restored" "$(admin "/key/info?key=$HASH" | json 'd.info.models.length')" \
  "$(echo "$GATE_KEY_MODELS" | tr ',' '\n' | wc -l | tr -d ' ')"
compose logs bootstrap 2>&1 | grep -v '"reconciled":\[\]' | tail -n 4

echo; echo "== the gate's key (\$$GATE_KEY_BUDGET_USD) stops every user once all of them together have spent it"
last=200
for n in $(seq 40); do
  last=$(post "user_crowd$n" /v1/chat/completions "{\"model\":\"mock\",$MESSAGES}" -o "$RUN/crowd" -w '%{http_code}')
  [ "$last" = 200 ] || break
  read -r -t 1 < <(tail -f /dev/null) || true
done
cut -c1-200 "$RUN/crowd"; echo
check "a fresh user is refused once the key is spent" "$last" 422
check "the refusal names the gate's key" "$(grep -c "Budget has been exceeded! Key=$HASH" "$RUN/crowd")" 1

echo; echo "== a key minted in LiteLLM works through the gate, on its own budget"
# LiteLLM answers a refused mint with an error body; mint prints the key, or the refusal's message.
mint() { admin /key/generate "$1" | json 'd.key ?? d.error?.message ?? JSON.stringify(d)'; }
with_key() { curl -s "$GATE/v1/chat/completions" -H "Authorization: Bearer $1" -H 'content-type: application/json' \
  -d "{\"model\":\"mock\",$MESSAGES}" "${@:2}"; }
code() { with_key "$1" -o /dev/null -w '%{http_code}'; }
info() { admin "/key/info?key=$(sha256 "$1")"; }
days='Math.round((new Date(d.info.expires) - Date.now()) / 864e5)'
KEY=$(mint '{"key_alias":"blank"}')
check "completion, though the gate's key is spent" "$(code "$KEY")" 200
check "models" "$(status "$GATE/v1/models" -H "Authorization: Bearer $KEY")" 200
check "blank budget, period, days, tpm, rpm" \
  "$(info "$KEY" | json "[d.info.max_budget, d.info.budget_duration, $days, d.info.tpm_limit, d.info.rpm_limit].join()")" \
  "0.3,30d,365,,"
check "management route" "$(status -X POST "$GATE/key/generate" -H "Authorization: Bearer $KEY" -d '{}')" 404
OWN=$(mint '{"key_alias":"own","max_budget":0.1,"duration":"7d","rpm_limit":50}')
check "chosen budget, days, rpm" "$(info "$OWN" | json "[d.info.max_budget, $days, d.info.rpm_limit].join()")" "0.1,7,50"
last=200
for _ in $(seq 12); do
  last=$(code "$OWN")
  [ "$last" = 200 ] || break
  read -r -t 2 < <(tail -f /dev/null) || true
done
check "stops at its own budget" "$last" 422
check "the other key is still served" "$(code "$KEY")" 200

echo; echo "== limits a key may not have, when minted or edited"
check "budget over the maximum" "$(mint '{"max_budget":0.6}' | grep -c 'max budget of at most 0.5')" 1
check "expiry over a year" "$(mint '{"duration":"400d"}' | grep -c 'at most 365 days')" 1
check "a budget that resets daily" "$(mint '{"budget_duration":"1d"}' | grep -c 'reset monthly')" 1
edit() { admin /key/update "{\"key\":\"$KEY\",$1}" | json 'd.error?.message ?? "updated"'; }
check "edit: budget over the maximum" "$(edit '"max_budget":0.6' | grep -c 'max budget of at most 0.5')" 1
check "edit: no budget" "$(edit '"max_budget":null' | grep -c 'max budget of at most 0.5')" 1
check "edit: never expires" "$(edit '"duration":"-1"' | grep -c 'at most 365 days')" 1
check "edit: within the limits" "$(edit '"max_budget":0.4')" updated
check "the gate's key has no expiry" "$(admin "/key/info?key=$HASH" | json 'd.info.expires')" null

echo; echo "== keys the gate refuses with 401"
check "made up" "$(code "sk-$(openssl rand -hex 24)")" 401
check "the master key" "$(code "$LITELLM_MASTER_KEY")" 401
check "the gate's key" "$(code "$GATE_KEY")" 401
SHORT=$(mint '{"duration":"3s"}')
read -r -t 4 < <(tail -f /dev/null) || true
check "expired" "$(code "$SHORT")" 401
admin /key/delete "{\"keys\":[\"$KEY\"]}" >/dev/null
check "deleted, though the gate remembers it" "$(code "$KEY")" 401

echo; echo "== the gate holds no master key"
compose exec -T gate env | sed -E 's/(KEY=sk-).*/\1<redacted>/' | sort
check "LITELLM_MASTER_KEY in the gate" "$(compose exec -T gate env | grep -c '^LITELLM_MASTER_KEY=' || true)" 0
check "the master key's value in the gate" "$(compose exec -T gate env | grep -cF "$LITELLM_MASTER_KEY" || true)" 0

echo; echo "== with the key set unreachable, a fresh gate answers 503, not 401"
compose stop issuer >/dev/null 2>&1
compose restart gate >/dev/null 2>&1
for _ in $(seq 30); do
  [ "$(status "$GATE/healthz")" = 200 ] && break
  read -r -t 1 < <(tail -f /dev/null) || true
done
curl -s -D - "$GATE/v1/models" -H "Authorization: Bearer $(token user_alice)" | tr -d '\r' | grep -iE '^HTTP|^retry-after|error'
echo
check "JWKS down" "$(status "$GATE/v1/models" -H "Authorization: Bearer $(token user_alice)")" 503

echo; [ "$fail" = 0 ] && echo "ALL PASS" || { echo "FAILED"; exit 1; }
