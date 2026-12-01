import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DesktopAgentRuntime } from "../runtime.js";
import { clearTrustedExtensionCache } from "./runner.js";

it.each([
  { names: ["A", "B"], replace: false },
  { names: ["A", "B", "C"], replace: false },
  { names: ["Persona fixture"], replace: true },
])("sends $names extension changes without accumulating across turns (replace=$replace)", async ({ names, replace }) => {
  const root = mkdtempSync(join(tmpdir(), "pi-prompt-chain-"));
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "Ready." }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n");
  });
  let runtime: DesktopAgentRuntime | undefined;
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const extensions = names.map((name) => {
      const entry = join(root, `${name}.ts`);
      writeFileSync(entry, `export default function (pi) {
        pi.on("before_agent_start", (event) => {
          if (event.messageType !== "user") return;
          if (!event.prompt) throw new Error("Missing user prompt");
          return { systemPrompt: ${replace ? '"EXTENSION REPLACEMENT"' : 'event.systemPrompt'} + "\\n\\nMARKER-${name}" };
        });
      }`);
      return { id: name, entry, label: name, root, source: "plugin" as const };
    });
    runtime = new DesktopAgentRuntime({
      host: {
        call: async <T>(method: string): Promise<T> => {
          if (method === "session.callTracePolicy") return { enabled: false, rawEvents: false, maxEntryKiB: 256, quotaMiB: 128 } as T;
          if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
          if (method === "provider.delegationSnapshot" || method === "session.appendMessage") return undefined as T;
          if (method === "todos.get") return { sessionId: "prompt-chain-fixture", todos: [] } as T;
          throw new Error(`Unexpected host call: ${method}`);
        },
        onNotification: () => () => {},
      },
      sessionId: "prompt-chain-fixture",
      projectPath: root,
      mode: "agent",
      thinkingLevel: "off",
      compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
      provider: {
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: extensions,
      ...(replace ? {
        persona: { version: 1, definition: { id: "fixture", name: "Fixture", prompt: "CONFIGURED PERSONA BODY" }, revision: "b".repeat(64), inheritToSubagents: false },
        promptBaseline: { version: 1, overrides: { "persona-precedence": "" } },
      } : {}),
      onEvent: () => {},
    });
    await runtime.loadTrustedExtensions();
    await runtime.prompt("First turn.");
    await runtime.prompt("Second turn.");
    expect(requests).toHaveLength(2);
    const prompts = requests.map((request) => request.messages
      .filter((message) => message.role === "system" || message.role === "developer")
      .map((message) => message.content).join("\n"));
    expect(prompts[0]).toContain(names.map((name) => `MARKER-${name}`).join("\n\n"));
    expect(prompts[1]).toBe(prompts[0]);
    for (const name of names) expect(prompts[1].split(`MARKER-${name}`)).toHaveLength(2);
    if (replace) {
      expect(prompts[1]).toMatch(/^CONFIGURED PERSONA BODY\n\nEXTENSION REPLACEMENT/);
      expect(prompts[1]).not.toContain("Session persona precedence");
    }
  } finally {
    await runtime?.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearTrustedExtensionCache();
    rmSync(root, { recursive: true, force: true });
  }
});
