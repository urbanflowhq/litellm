/**
 * What the gate does with one top-level body field. `pass` forwards it unchanged. `model` admits one model name: LiteLLM
 * sends a comma-separated name to every model in it while holding back the budget of one. `messages` admits a list of
 * messages, not the list of lists LiteLLM runs as a batch. `outputTokens` admits a positive integer and forwards it
 * unchanged: LiteLLM holds the price of that many output tokens, or of the model's maximum if smaller. `single`
 * caps a choice count at 1. `functionTools` admits only tools the client runs itself, so no provider-side tool (web
 * search, code interpreter, remote MCP) bills outside LiteLLM's token prices.
 */
type FieldRule = "pass" | "model" | "messages" | "outputTokens" | "single" | "functionTools" | "text";

/**
 * A POST route's body. Only `fields` may appear; any other key is refused with 400. `fixed` is written over the client's
 * body.
 */
export type BodySchema = {
  fields: Readonly<Record<string, FieldRule>>;
  fixed?: Readonly<Record<string, unknown>>;
  required?: readonly string[];
  userInHeaderOnly?: true;
};

export type Route = { method: "GET"; path: string } | { method: "POST"; path: string; body: BodySchema };

// The documented request parameters of each OpenAI-shaped endpoint, less every one that names the end user, reaches
// stored state, buys a priced tier or tool LiteLLM does not meter as tokens, or is one of LiteLLM's own controls.
const SAMPLING = { temperature: "pass", top_p: "pass", stream: "pass", stream_options: "pass" } as const;

const CHAT: BodySchema = {
  fields: {
    model: "model",
    messages: "messages",
    ...SAMPLING,
    frequency_penalty: "pass",
    presence_penalty: "pass",
    logit_bias: "pass",
    logprobs: "pass",
    top_logprobs: "pass",
    max_tokens: "outputTokens",
    max_completion_tokens: "outputTokens",
    n: "single",
    seed: "pass",
    stop: "pass",
    response_format: "pass",
    tools: "functionTools",
    tool_choice: "pass",
    parallel_tool_calls: "pass",
    reasoning_effort: "pass",
    verbosity: "pass",
    prompt_cache_key: "pass",
    prediction: "pass",
  },
};

const RESPONSES: BodySchema = {
  fields: {
    model: "model",
    input: "pass",
    instructions: "pass",
    ...SAMPLING,
    max_output_tokens: "outputTokens",
    max_tool_calls: "pass",
    tools: "functionTools",
    tool_choice: "pass",
    parallel_tool_calls: "pass",
    reasoning: "pass",
    text: "pass",
    truncation: "pass",
    include: "pass",
    top_logprobs: "pass",
    prompt_cache_key: "pass",
    store: "pass",
  },
  // Nothing is kept at the provider between requests, so no request can read another user's stored state.
  fixed: { store: false },
};

const EMBEDDINGS: BodySchema = {
  fields: { model: "model", input: "pass", dimensions: "pass", encoding_format: "pass" },
};

const IMAGES: BodySchema = {
  fields: { model: "model", prompt: "text", n: "single" },
  required: ["model", "prompt"],
  userInHeaderOnly: true,
  fixed: { n: 1 },
};

const ROUTES: readonly Route[] = [
  { method: "POST", path: "/v1/chat/completions", body: CHAT },
  { method: "POST", path: "/chat/completions", body: CHAT },
  { method: "POST", path: "/v1/responses", body: RESPONSES },
  { method: "POST", path: "/responses", body: RESPONSES },
  { method: "POST", path: "/v1/embeddings", body: EMBEDDINGS },
  { method: "POST", path: "/embeddings", body: EMBEDDINGS },
  { method: "POST", path: "/v1/images/generations", body: IMAGES },
  { method: "GET", path: "/v1/models" },
  { method: "GET", path: "/models" },
];

const BY_ROUTE = new Map(ROUTES.map((route) => [`${route.method} ${route.path}`, route]));

/** The route for exactly this method and path. No normalisation: a path that needs any is not on the list. */
export const routeFor = (method: string | undefined, path: string): Route | undefined =>
  BY_ROUTE.get(`${method} ${path}`);

const CLIENT_TOOLS = new Set(["function", "custom"]);
const MODEL_NAME = /^[A-Za-z0-9._:/-]{1,128}$/;
const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

export type Shaped = { ok: true; body: Record<string, unknown> } | { ok: false; message: string };

/** `sub` is the end user the request names; a minted key's request names none. */
export function shapeBody(schema: BodySchema, body: Record<string, unknown>, sub: string | undefined): Shaped {
  const shaped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(body)) {
    const rule = Object.hasOwn(schema.fields, name) ? schema.fields[name] : undefined;
    switch (rule) {
      case undefined:
        return { ok: false, message: `The field ${JSON.stringify(name)} is not accepted on this route` };
      case "pass":
        shaped[name] = value;
        break;
      case "text":
        if (typeof value !== "string" || value.trim().length === 0)
          return { ok: false, message: `${name} must be a non-empty string` };
        shaped[name] = value;
        break;
      case "model":
        if (typeof value !== "string" || !MODEL_NAME.test(value))
          return { ok: false, message: `${name} must name one model` };
        shaped[name] = value;
        break;
      case "messages":
        if (!Array.isArray(value) || !value.every(isObject))
          return { ok: false, message: `${name} must be a list of messages` };
        shaped[name] = value;
        break;
      case "outputTokens":
        if (!Number.isInteger(value) || (value as number) < 1)
          return { ok: false, message: `${name} must be a positive integer` };
        shaped[name] = value;
        break;
      case "single":
        shaped[name] = 1;
        break;
      case "functionTools": {
        const tools = Array.isArray(value) ? (value as unknown[]) : undefined;
        const usable = tools?.every(
          (tool) => isObject(tool) && CLIENT_TOOLS.has((tool as { type?: unknown }).type as string),
        );
        if (!usable) return { ok: false, message: `${name} may hold only function and custom tools` };
        shaped[name] = value;
        break;
      }
    }
  }
  for (const field of schema.required ?? []) {
    if (!Object.hasOwn(shaped, field)) return { ok: false, message: `${field} is required` };
  }
  const user = sub === undefined || schema.userInHeaderOnly ? {} : { user: sub };
  return { ok: true, body: { ...shaped, ...schema.fixed, ...user } };
}
