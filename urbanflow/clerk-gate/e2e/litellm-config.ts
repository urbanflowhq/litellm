import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LITELLM_IMAGE } from "../../infra/image.ts";
import { litellmConfig, modelNames, tracingEnv } from "../../infra/litellm-config.ts";
import { FOUNDRY_MODELS, KEYED_PROVIDERS } from "../../infra/models.ts";

const BUDGET = { id: "clerk-end-user", maxBudgetUsd: 0.2, duration: "30d", rpm: 100 };
const GATE_KEY_BUDGET = { maxBudgetUsd: 1, duration: "30d" };
const PRICE = { input_cost_per_token: 0.001, output_cost_per_token: 0.001, max_output_tokens: 40 };

const config = litellmConfig({
  foundry: { account: "e2e-never-called", models: FOUNDRY_MODELS },
  keyedProviders: KEYED_PROVIDERS,
  budget: BUDGET,
  tracing: true,
  extraModels: [
    {
      model_name: "mock",
      litellm_params: {
        model: "openai/mock",
        api_key: "none",
        mock_response: "The gate let this request through to LiteLLM, which answered from its mock.",
      },
      model_info: PRICE,
    },
    {
      model_name: "mock-tools",
      litellm_params: {
        model: "openai/mock-tools",
        api_key: "none",
        mock_tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Singapore"}' } },
        ],
      },
      model_info: PRICE,
    },
    {
      model_name: "unpriced",
      litellm_params: { model: "openai/unpriced-e2e-model", api_key: "none", mock_response: "free" },
    },
  ],
});
const imageProviderByModel = new Map([
  ["gemini-nano-banana-2.1", "http://image-provider:8080/v1beta"],
  ["gpt-image-2", "http://image-provider:8080/v1"],
]);
const smokeConfig = {
  ...config,
  model_list: config.model_list.map((entry) => {
    const apiBase = imageProviderByModel.get(entry.model_name);
    return apiBase === undefined ? entry : { ...entry, litellm_params: { ...entry.litellm_params, api_base: apiBase } };
  }),
};
const dir = process.argv[2];
if (dir === undefined) throw new Error("usage: litellm-config.ts <dir>");
writeFileSync(join(dir, "litellm-config.json"), JSON.stringify(smokeConfig, null, 2));
const deployed = [
  ...FOUNDRY_MODELS.map((model) => model.name),
  ...KEYED_PROVIDERS.flatMap((p) => [...p.models, ...(p.imageModels ?? [])]),
];
const tracing = Object.entries(tracingEnv("http://traces:4318", "e2e"));
writeFileSync(join(dir, "tracing.env"), tracing.map(([name, value]) => `${name}=${value}\n`).join(""));
process.stdout.write(
  `LITELLM_IMAGE=${LITELLM_IMAGE}\n` +
    `END_USER_BUDGET_ID=${BUDGET.id}\nEND_USER_BUDGET_USD=${BUDGET.maxBudgetUsd}\n` +
    `END_USER_BUDGET_DURATION=${BUDGET.duration}\nEND_USER_RPM=${BUDGET.rpm}\n` +
    `GATE_KEY_BUDGET_USD=${GATE_KEY_BUDGET.maxBudgetUsd}\nGATE_KEY_BUDGET_DURATION=${GATE_KEY_BUDGET.duration}\n` +
    `GATE_KEY_MODELS=${modelNames(config).join(",")}\nDEPLOYED_MODELS=${deployed.join(",")}\n`,
);
