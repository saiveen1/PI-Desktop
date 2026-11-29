import { useEffect, useMemo, useState } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import { useChatSessionCapability } from "../../../hooks/use-chat-session-capability";
import { api } from "../../../lib/api";
import { toolResultImageSet, type ToolImageSet } from "../../../lib/tool-result-images";

// Use the existing Host single-message cap, not the uncapped transcript endpoint.
const IMAGE_RECOVERY_CONTENT_LIMIT = 256 * 1024;
const reads = new WeakMap<UiMessage, { sessionId: string; value: Promise<ToolImageSet | undefined> }>();

function readImageSet(message: UiMessage, original: ToolImageSet, sessionId: string) {
  const read = reads.get(message);
  if (read?.sessionId === sessionId) return read.value;
  const value = api.getSession(sessionId, {
    messageAround: message.id, messageLimit: 1, contentLimit: IMAGE_RECOVERY_CONTENT_LIMIT,
  }).then(({ session }) => {
    if (session?.id !== sessionId) return;
    const tool = session.messages.find((row) => row.id === message.id && row.role === "tool" && row.toolCallId === message.toolCallId);
    if (!tool) return;
    const result = toolResultImageSet(tool);
    if (result.images.some((image) => image.dataUrl) && result.images.length >= original.images.length) return result;
  }).catch(() => undefined);
  reads.set(message, { sessionId, value });
  void value.then((result) => {
    if (!result && reads.get(message)?.value === value) reads.delete(message);
  });
  return value;
}

export function useRestoredToolImages(messages: readonly UiMessage[], sessionId: string | undefined, visible: boolean) {
  const sources = useMemo(() => messages.map((message) => ({ message, original: toolResultImageSet(message) })), [messages]);
  const allowed = useChatSessionCapability("canUseLocalTools");
  const target = allowed && sessionId && !sessionId.startsWith("native-pi:") ? sessionId : undefined;
  const [restored, setRestored] = useState<{ sessionId: string; images: Map<UiMessage, ToolImageSet | undefined> }>();
  useEffect(() => {
    if (!visible || !target) return;
    let current = true;
    for (const { message, original } of sources) {
      if (!original.inlineOmitted) continue;
      void readImageSet(message, original, target).then((result) => {
        if (!current) return;
        setRestored((previous) => {
          const images = previous?.sessionId === target ? previous.images : undefined;
          if (images?.has(message) && images.get(message) === result) return previous;
          const next = new Map<UiMessage, ToolImageSet | undefined>();
          for (const source of messages) if (images?.has(source)) next.set(source, images.get(source));
          return { sessionId: target, images: next.set(message, result) };
        });
      });
    }
    return () => { current = false; };
  }, [messages, sources, target, visible]);
  const settled = restored && restored.sessionId === target ? restored.images : undefined;
  return useMemo(() => sources.map(({ message, original }) => ({
    message,
    result: settled?.get(message) ?? original,
    restoring: !!target && original.inlineOmitted && !settled?.has(message),
  })), [sources, target, settled]);
}
