import type { EndUserBudget } from "../clerk-gate/src/config.ts";
import type { FoundryModel, KeyedProvider } from "./models.ts";

export type ModelEntry = {
  model_name: string;
  litellm_params: Record<string, unknown>;
  model_info?: Record<string, unknown>;
};

const foundryEntry = (model: FoundryModel, account: string): ModelEntry => ({
  model_name: model.name,
  litellm_params: {
    model: `${model.provider}/${model.name}`,
    api_base:
      model.provider === "azure" ? `https://${account}.openai.azure.com` : `https://${account}.services.ai.azure.com`,
  },
});

const keyedEntries = (provider: KeyedProvider): ModelEntry[] => {
  const entry = (model: string): ModelEntry => ({
    model_name: model,
    litellm_params: { model: `${provider.name}/${model}`, api_key: `os.environ/${provider.env}` },
  });
  return [
    ...provider.models.map(entry),
    ...(provider.imageModels ?? []).map((model) => ({ ...entry(model), model_info: { mode: "image_generation" } })),
  ];
};

export type LitellmConfigInput = {
  foundry?: { account: string; models: readonly FoundryModel[] };
  keyedProviders: readonly KeyedProvider[];
  extraModels?: readonly ModelEntry[];
  budget: EndUserBudget;
};

/** LiteLLM's config file. It holds no secret: each one is an `os.environ/` reference to the container's environment. */
export function litellmConfig(input: LitellmConfigInput) {
  const { foundry } = input;
  return {
    model_list: [
      ...(foundry === undefined ? [] : foundry.models.map((model) => foundryEntry(model, foundry.account))),
      ...input.keyedProviders.flatMap(keyedEntries),
      ...(input.extraModels ?? []),
    ],
    litellm_settings: {
      // With no API key on a deployment, LiteLLM signs in to Foundry as the identity AZURE_CLIENT_ID names.
      enable_azure_ad_token_refresh: true,
      max_end_user_budget_id: input.budget.id,
      // A request LiteLLM cannot price writes no spend, so it would escape every budget.
      block_requests_for_models_without_pricing: true,
    },
    general_settings: {
      master_key: "os.environ/LITELLM_MASTER_KEY",
      disable_master_key_return: true,
      // Refuse a request when spend cannot be read back, rather than admit it against an unknown balance.
      fail_closed_budget_enforcement: true,
      // key_policy.py, beside this file: the default and highest limits of a key minted in the admin dashboard.
      custom_key_generate: "key_policy.fill_defaults",
      custom_key_policy: "key_policy.enforce_limits",
    },
  };
}

/** The names clients send, which are also the only models the gate's key may call. */
export const modelNames = (config: ReturnType<typeof litellmConfig>) =>
  config.model_list.map((entry) => entry.model_name);
