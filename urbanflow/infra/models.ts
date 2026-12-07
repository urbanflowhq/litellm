/**
 * A Foundry model deployment. `name` is both the Azure deployment name and the model name clients send. It is spelled
 * as LiteLLM's cost map spells the model, because a request LiteLLM cannot price writes no spend and so escapes the
 * end-user budget.
 */
export type FoundryModel = {
  name: string;
  /** `azure` calls the account's Azure OpenAI surface; `azure_ai` calls its model inference surface. */
  provider: "azure" | "azure_ai";
  model: { format: string; name: string; version: string };
  /** GlobalStandard capacity, in thousands of tokens per minute. */
  capacity: number;
};

// All sold by Azure, so the startup credits pay for them. Offered as GlobalStandard in eastus2
// (az cognitiveservices model list -l eastus2, 2026-12-08).
export const FOUNDRY_MODELS: readonly FoundryModel[] = [
  {
    name: "gpt-6-luna",
    provider: "azure",
    model: { format: "OpenAI", name: "gpt-6-luna", version: "2026-09-22" },
    capacity: 50,
  },
  {
    name: "gpt-6.1-sol",
    provider: "azure",
    model: { format: "OpenAI", name: "gpt-6.1-sol", version: "2026-09-29" },
    capacity: 20,
  },
  {
    name: "deepseek-v4-flash",
    provider: "azure_ai",
    model: { format: "DeepSeek", name: "DeepSeek-V4-Flash", version: "2026-04-23" },
    capacity: 20,
  },
];

/** A provider reached with a key instead of the managed identity. Only the models listed are offered. */
export type KeyedProvider = {
  name: string;
  env: string;
  secret: string;
  config: string;
  /** Spelled as LiteLLM's cost map spells them, for the same reason as FOUNDRY_MODELS. */
  models: readonly string[];
};

// Claude is here and not in FOUNDRY_MODELS: on Foundry it is billed through the Marketplace, outside the credits.
// The current Sonnet and Haiku (model_prices_and_context_window.json in the pinned image, 2026-12-08).
export const KEYED_PROVIDERS: readonly KeyedProvider[] = [
  {
    name: "anthropic",
    env: "ANTHROPIC_API_KEY",
    secret: "anthropic-api-key",
    config: "anthropicApiKey",
    models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
  },
];
