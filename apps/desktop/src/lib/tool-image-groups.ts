import type { UiMessage } from "@pi-desktop/shared";
import type { AssistantTurnPart } from "./assistant-turns";
import { groupGeneratedImageMessages } from "./generated-image-groups";
import { toolResultImageSet } from "./tool-result-images";

/** Reading an existing image is process context, not a delivered artifact. */
export function isInspectionRead(message: UiMessage): boolean {
  return message.toolName === "Read" && !toolResultImageSet(message).generated;
}

export function turnToolImageMessages(parts: readonly AssistantTurnPart[]): UiMessage[] {
  return parts.flatMap((part) => part.kind === "activity"
    ? part.items.flatMap((item) => item.kind === "tool" && !isInspectionRead(item.message)
      ? [item.message] : [])
    : []);
}

type TurnImageOutput = ReturnType<typeof groupGeneratedImageMessages>[number] | { kind: "browser"; messages: UiMessage[] };

export function turnToolImageOutputs(parts: readonly AssistantTurnPart[]): TurnImageOutput[] {
  const outputs: TurnImageOutput[] = [];
  const screenshots: UiMessage[] = [];
  for (const output of groupGeneratedImageMessages(turnToolImageMessages(parts))) {
    if (output.kind === "other" && output.message.toolName === "plugin_pi_browser_Browser") {
      const result = toolResultImageSet(output.message);
      if (!result.generated && (result.images.length || result.issueCodes.length || result.displayOmitted)) {
        if (!screenshots.length) outputs.push({ kind: "browser", messages: screenshots });
        screenshots.push(output.message);
        continue;
      }
    }
    outputs.push(output);
  }
  return outputs;
}
