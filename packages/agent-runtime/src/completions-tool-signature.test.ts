import { describe, expect, it } from "vitest";
import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-completions";

const model: Model<"openai-completions"> = {
  id: "fixture", name: "Fixture", api: "openai-completions", provider: "relay", baseUrl: "https://fixture.invalid",
  reasoning: true, input: ["text"], contextWindow: 10000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const user: Message = { role: "user", content: "Look up A and B", timestamp: 1 };
function response(deltas: object[], finish: string) {
  const wire = deltas.map((delta, i) => JSON.stringify({ choices: [{ index: 0, delta,
    finish_reason: i === deltas.length - 1 ? finish : null }] }));
  return new Response(wire.map(json => `data: ${json}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Gemini tool signatures over Chat Completions", () => {
  it.each(["same binding", "different model", "different provider"])("replays only the signed parallel call: %s", async binding => {
    const calls = ["A", "B"].map((id, index) => ({ index, id, type: "function", function: { name: "Grep", arguments: "{}" } }));
    const signed = { google: { thought_signature: "opaque+/=" } };
    const assistant = await stream(model, normalizeContext({ messages: [user] }), {
      apiKey: "fixture", fetch: async () => response([
        { tool_calls: calls },
        { tool_calls: [{ index: 1, extra_content: { google: { thought_signature: 7 } } },
          { index: 0, extra_content: { ...signed, unrelated: "do not forward" } }] },
        { tool_calls: [{ index: 0, extra_content: { google: { thought_signature: "" } } }] },
      ], "tool_calls"),
    }).result();
    expect(assistant.stopReason).toBe("toolUse");
    const results: Message[] = calls.map(c => ({ role: "toolResult", toolCallId: c.id, toolName: "Grep",
      content: [{ type: "text", text: c.id }], isError: false, timestamp: 2 }));
    const target = { ...model, ...(binding === "different model" ? { id: "other" } : binding === "different provider" ? { provider: "other" } : {}) };
    let messages: { role: string; tool_calls?: unknown[]; reasoning_details?: unknown }[] = [];
    const next = await stream(target, normalizeContext({ messages: [user, assistant, ...results] }), {
      apiKey: "fixture", fetch: async (_url, init) => {
        messages = JSON.parse(String(init?.body)).messages;
        return response([{ content: "done" }], "stop");
      },
    }).result();
    expect(next.stopReason).toBe("stop");
    const replay = messages.find(m => m.role === "assistant");
    expect(replay?.tool_calls).toEqual(calls.map(({ index, ...call }) => ({ ...call,
      ...(index === 0 && binding === "same binding" ? { extra_content: signed } : {}) })));
    expect(replay?.reasoning_details).toBeUndefined();
  });
});
