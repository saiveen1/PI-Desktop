import { expect, it } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { CallTraceKind } from "@pi-desktop/shared";
import { CallTraceAttempt } from "./call-trace-attempt.js";
import type { TraceBody } from "./call-trace-body.js";
import { usageToPi } from "./agent-messages.js";
import { createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { responsesModel } from "./test-support/responses-terminal-fixture.js";

function fixture(api: Api, sources: Record<string, string>, limit = 4096, secrets: string[] = []) {
  const rows: (TraceBody & { kind: CallTraceKind })[] = [];
  const attempt = new CallTraceAttempt(api, limit, secrets, false, (kind, body) => rows.push({ kind, ...body }), sources);
  return { attempt, request: () => {
    const requests = rows.filter(row => row.kind === "request");
    expect(requests).toHaveLength(1);
    return requests[0]!;
  } };
}

it("records exact and grouped matches in the final Responses payload after the hook, never in user or tool text", async () => {
  const apiKey = "fixture-private-provider-key";
  const model: Model<"openai-responses"> = { ...responsesModel, reasoning: false };
  const provider: RuntimeProviderConfig = {
    id: "fixture", name: "Fixture", modelId: model.id, apiKey, baseUrl: model.baseUrl,
    apiStyle: "responses", supportsReasoning: false, supportedThinkingLevels: ["off"],
  };
  const sources = { baseline: "Original baseline.", "SYSTEM.md": "Use the fixture.", persona: "Be concise.",
    skills: "Be concise.", "project:notes": "Only in user and tool text", [apiKey]: "Ignore this private label." };
  const first = fixture(model.api, sources, 4096, [apiKey]);
  const second = fixture(model.api, sources, 4096, [apiKey]);
  const requestBodies: string[] = [];
  for (const [index, entry] of [first, second].entries()) {
    const stream = createProviderModels(provider, model).streamSimple(model, { messages: [
      { role: "system", content: sources.baseline, timestamp: 1 },
      { role: "user", content: sources["project:notes"], timestamp: 2 },
    ] }, entry.attempt.options({
      maxRetries: 0,
      onPayload: (value) => ({ ...value as Record<string, unknown>, input: index === 0 ? [
        { role: "system", content: `Leading instruction.\n\n${sources["SYSTEM.md"]}\n\n${sources.persona}` },
        { role: "developer", content: [{ type: "input_text", text: "Ignore this private label." }] },
        { role: "developer", content: [{ type: "input_text", text: `Safe text ${apiKey}` }] },
        { role: "user", content: sources["project:notes"] },
      ] : [{ type: "message", role: "developer", content: [{ type: "input_text", text: sources["SYSTEM.md"] }] }],
      tools: [{ type: "function", name: "Check", description: sources["project:notes"], parameters: {} }] }),
      fetch: async (_input, init) => {
        requestBodies.push(String(init?.body));
        return new Response("{}", { status: 400 });
      },
    }));
    entry.attempt.finish(await stream.result());
  }
  expect(requestBodies).toHaveLength(2);
  const firstTrace = JSON.parse(first.request().body);
  expect(firstTrace.source).toBe("http-body");
  expect(firstTrace.instructionSourceMatches).toEqual([
    { path: "input[0].content", keys: ["SYSTEM.md"], scope: "part" },
    { path: "input[0].content", keys: ["persona", "skills"], scope: "ambiguous" },
  ]);
  expect(first.request().body).toContain("Safe text [REDACTED]");
  expect(first.request().body).not.toContain(apiKey);
  expect(requestBodies[0]).toContain(apiKey);
  expect(JSON.parse(second.request().body)).toEqual({ source: "http-body", payload: JSON.parse(requestBodies[1]!),
    instructionSourceMatches: [{ path: "input[0].content[0].text", keys: ["SYSTEM.md"], scope: "whole" }] });
});

const terminal: AssistantMessage = { role: "assistant", api: responsesModel.api, model: responsesModel.id,
  provider: "fixture", usage: usageToPi(undefined), stopReason: "stop", content: [], timestamp: 1 };

it("keeps adapter fallback distinct, and never adds source metadata to clipped or unsupported observations", async () => {
  const google = fixture("google-generative-ai", { mode: "Follow the mode." });
  const params = { config: { systemInstruction: "Follow the mode." }, contents: [] };
  await google.attempt.options({}).onPayload?.(params, responsesModel);
  google.attempt.finish(terminal);
  expect(JSON.parse(google.request().body)).toEqual({ source: "adapter-onPayload", wireBodyObserved: false,
    payload: params, instructionSourceMatches: [{ path: "config.systemInstruction", keys: ["mode"], scope: "whole" }] });

  const clipped = fixture("openai-responses", { mode: "Follow the mode." }, 1024);
  await clipped.attempt.options({ fetch: async () => new Response() }).fetch!("https://fixture.invalid", {
    body: JSON.stringify({ instructions: "Follow the mode.", input: [{ role: "user", content: "Unrelated text. ".repeat(200) }] }),
  });
  clipped.attempt.finish(terminal);
  expect(clipped.request()).toMatchObject({ state: "truncated" });
  expect(clipped.request().body).not.toContain("instructionSourceMatches");

  const unsupported = fixture("google-generative-ai", { mode: "Follow the mode." });
  unsupported.attempt.finish(terminal);
  expect(unsupported.request().state).toBe("unavailable");
});

it("does not shorten the original request to make room for source metadata", async () => {
  const payload = { model: "fixture", messages: [{ role: "system", content: "Known instruction." }] };
  const withoutMatches = fixture("openai-completions", {}, 1024);
  const manySources = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`grouped-source-${i}`, "Known instruction."]));
  const withMatches = fixture("openai-completions", manySources, 1024);
  for (const entry of [withoutMatches, withMatches]) {
    await entry.attempt.options({ fetch: async () => new Response() }).fetch!("https://fixture.invalid", { body: JSON.stringify(payload) });
    entry.attempt.finish(terminal);
  }
  expect(withMatches.request()).toEqual(withoutMatches.request());
  expect(JSON.parse(withMatches.request().body)).toEqual({ source: "http-body", payload });
});

it("preserves the structured Pi section and records only exact embedded-source matches", async () => {
  const relay = fixture("pi-messages", { "project:AGENTS.md": "Use workspace rules." });
  const payload = { model: "fixture", context: { messages: [{ role: "system", content: "", sections: {
    project: "Closest workspace has priority.\n\nUse workspace rules.",
  } }] } };
  await relay.attempt.options({ fetch: async () => new Response() }).fetch!("https://fixture.invalid", { body: JSON.stringify(payload) });
  relay.attempt.finish(terminal);
  expect(JSON.parse(relay.request().body)).toEqual({ source: "http-body", payload, instructionSourceMatches: [
    { path: 'context.messages[0].sections["project"]', scope: "part", keys: ["project:AGENTS.md"] },
  ] });
});
