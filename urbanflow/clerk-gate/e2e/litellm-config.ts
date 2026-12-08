// Writes the deployed LiteLLM config into <dir> with the models a mock that calls no provider. The deployed models
// are listed too, never called, so run.sh can check LiteLLM prices each one. The mocks are priced so that a few
// requests exhaust the budgets below; `unpriced` is not. LiteLLM holds back the price of the most output a request
// may ask for, at most the model's `max_output_tokens`, so the mocks' small maximum keeps each hold inside the budgets. Prints the image, the budgets and the models as env lines.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LITELLM_IMAGE } from "../../infra/image.ts";
import { litellmConfig, modelNames } from "../../infra/litellm-config.ts";
import { FOUNDRY_MODELS, KEYED_PROVIDERS } from "../../infra/models.ts";

const BUDGET = { id: "clerk-end-user", maxBudgetUsd: 0.2, duration: "30d", rpm: 100 };
const GATE_KEY_BUDGET = { maxBudgetUsd: 1, duration: "30d" };
const PRICE = { input_cost_per_token: 0.001, output_cost_per_token: 0.001, max_output_tokens: 40 };

const config = litellmConfig({
  foundry: { account: "e2e-never-called", models: FOUNDRY_MODELS },
  keyedProviders: KEYED_PROVIDERS,
  budget: BUDGET,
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
const dir = process.argv[2];
if (dir === undefined) throw new Error("usage: litellm-config.ts <dir>");
writeFileSync(join(dir, "litellm-config.json"), JSON.stringify(config, null, 2));
const deployed = [...FOUNDRY_MODELS.map((model) => model.name), ...KEYED_PROVIDERS.flatMap((p) => p.models)];
process.stdout.write(
  `LITELLM_IMAGE=${LITELLM_IMAGE}\n` +
    `END_USER_BUDGET_ID=${BUDGET.id}\nEND_USER_BUDGET_USD=${BUDGET.maxBudgetUsd}\n` +
    `END_USER_BUDGET_DURATION=${BUDGET.duration}\nEND_USER_RPM=${BUDGET.rpm}\n` +
    `GATE_KEY_BUDGET_USD=${GATE_KEY_BUDGET.maxBudgetUsd}\nGATE_KEY_BUDGET_DURATION=${GATE_KEY_BUDGET.duration}\n` +
    `GATE_KEY_MODELS=${modelNames(config).join(",")}\nDEPLOYED_MODELS=${deployed.join(",")}\n`,
);
