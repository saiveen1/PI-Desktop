import { promptBaselineText, type PromptBaseline } from "@pi-desktop/shared";

/** Only request identifiers belong here, never the full provider configuration. */
export function runtimeModelIdentityPrompt(providerId: string, modelId: string, baseline?: PromptBaseline): string {
  return promptBaselineText(baseline, "model-identity", {
    modelId: JSON.stringify(modelId), providerId: JSON.stringify(providerId),
  });
}
