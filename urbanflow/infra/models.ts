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

// All sold by Azure, so the startup credits pay for them. Offered as GlobalStandard in eastus2, with quota on this
// subscription (az cognitiveservices model list and usage list -l eastus2, 2026-12-08). Azure grants no quota for its
// OpenAI GPT models here, so those come from OpenAI by key (KEYED_PROVIDERS).
export const FOUNDRY_MODELS: readonly FoundryModel[] = [
  {
    name: "deepseek-v4-flash",
    provider: "azure_ai",
    model: { format: "DeepSeek", name: "DeepSeek-V4-Flash", version: "2026-04-23" },
    capacity: 20,
  },
  {
    name: "kimi-k3.1-pro",
    provider: "azure_ai",
    model: { format: "MoonshotAI", name: "Kimi-K3.1-Pro", version: "2026-11-04" },
    capacity: 20,
  },
  {
    name: "gpt-oss-120b",
    provider: "azure_ai",
    model: { format: "OpenAI-OSS", name: "gpt-oss-120b", version: "4" },
    capacity: 50,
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
  imageModels?: readonly string[];
};

// Claude is here and not in FOUNDRY_MODELS: on Foundry it is billed through the Marketplace, outside the credits.
// GPT is here because Azure grants this subscription no quota for it. Gemini's key belongs to the GCP project
// urbanflow-gcp (citysyntax.io), whose billing account the operator chose on 2026-12-08. Each model is in
// model_prices_and_context_window.json at the pinned image's release (v1.112.2, 2026-12-08).
export const KEYED_PROVIDERS: readonly KeyedProvider[] = [
  {
    name: "anthropic",
    env: "ANTHROPIC_API_KEY",
    secret: "anthropic-api-key",
    config: "anthropicApiKey",
    models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
  },
  {
    name: "openai",
    env: "OPENAI_API_KEY",
    secret: "openai-api-key",
    config: "openaiApiKey",
    models: ["gpt-6-luna", "gpt-6.1-sol"],
    imageModels: ["gpt-image-2"],
  },
  {
    name: "gemini",
    env: "GEMINI_API_KEY",
    secret: "gemini-api-key",
    config: "geminiApiKey",
    models: ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-3.8-flash"],
    imageModels: ["gemini-nano-banana-2.1"],
  },
];
