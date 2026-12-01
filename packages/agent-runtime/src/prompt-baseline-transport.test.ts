import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";
import {
  isPromptBaseline,
  PROMPT_BASELINE_LIMITS,
  PROMPT_BASELINE_SECTIONS,
  readNdjsonLines,
  type AgentEventEnvelope,
  type SessionPersona,
  type UiMessage,
} from "@pi-desktop/shared";

const sessionId = "baseline-transport-fixture";
const persona: SessionPersona = {
  version: 1, revision: "a".repeat(64), inheritToSubagents: true,
  definition: { id: "fixture", name: "Fixture", prompt: "SELECTED PERSONA BODY" },
};
const finished = "Fixture task is complete.";

type ProviderRequest = {
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
};
type RpcFrame = {
  id?: string;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string; data?: { errorCode: string } };
  params?: unknown;
};

/** Run the source sidecar over its real stdio protocol, not a private constructor or method. */
async function sidecarFixture(root: string) {
  const bundle = join(root, "sidecar.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./sidecar.ts", import.meta.url))],
    alias: { "@pi-desktop/shared": fileURLToPath(new URL("../../shared/src/index.ts", import.meta.url)) },
    outfile: bundle, bundle: true, platform: "node", format: "esm",
    define: { PI_BUNDLED_NODE: "true" },
    banner: { js: [
      'import { createRequire as fixtureRequire } from "node:module";',
      'import { fileURLToPath as fixturePath } from "node:url";',
      'import { dirname as fixtureDirname } from "node:path";',
      'const require = fixtureRequire(import.meta.url);',
      'const __dirname = fixtureDirname(fixturePath(import.meta.url));',
    ].join(" ") },
  });
  const codingAgentEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const photonEntry = createRequire(codingAgentEntry).resolve("@silvia-odwyer/photon-node");
  await copyFile(join(dirname(photonEntry), "photon_rs_bg.wasm"), join(root, "photon_rs_bg.wasm"));
  const child = spawn(process.execPath, [bundle], {
    cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PI_DESKTOP_PROXY_JSON: "", NODE_USE_ENV_PROXY: "0", NO_PROXY: "127.0.0.1" },
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const bus = new EventEmitter();
  const history = new Map<string, UiMessage>();
  const unexpected: string[] = [];
  let stderr = "";
  let seq = 0;
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  child.on("error", (error) => { stderr += String(error); });
  child.stdin.on("error", (error) => { stderr += String(error); });
  function write(payload: object) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  }
  const output = readNdjsonLines(child.stdout, (line) => {
    const frame = JSON.parse(line) as RpcFrame;
    if (frame.method === "host.proxy") {
      const { method, params } = frame.params as { method: string; params: { message?: UiMessage } };
      switch (method) {
        case "session.get": write({ id: frame.id, result: { session: { messages: [...history.values()] } } }); return;
        case "session.callTracePolicy": write({ id: frame.id, result: { enabled: false, rawEvents: false, maxEntryKiB: 256, quotaMiB: 128 } }); return;
        case "tools.fileBatchCapabilities": write({ id: frame.id, result: { version: 1, supported: false } }); return;
        case "provider.delegationSnapshot": write({ id: frame.id, result: { revision: "fixture", modelKeys: [] } }); return;
        case "todos.get": write({ id: frame.id, result: { sessionId, todos: [] } }); return;
        case "session.appendMessage":
          if (params.message) history.set(params.message.id, params.message);
          write({ id: frame.id, result: null }); return;
        default:
          unexpected.push(method);
          write({ id: frame.id, error: { code: -32601, message: `Unexpected fixture Host call: ${method}` } }); return;
      }
    }
    if (frame.method === "agent.event") {
      const envelope = frame.params as AgentEventEnvelope;
      if (!envelope.parentToolCallId && envelope.event.type === "message_end") history.set(envelope.event.message.id, envelope.event.message);
      if (!envelope.parentToolCallId && (envelope.event.type === "agent_end" || envelope.event.type === "error")) {
        bus.emit(`turn:${envelope.turnId}`, envelope);
      }
      return;
    }
    if (frame.id) bus.emit(`rpc:${frame.id}`, frame);
  });
  function wait<T>(event: string): Promise<T> {
    return once(bus, event, { signal: AbortSignal.timeout(10_000) }).then(([value]) => value as T, () => {
      throw new Error(`No fixture frame for ${event}: ${stderr}`);
    });
  }
  function rpc(method: string, params: object): Promise<RpcFrame> {
    const id = `fixture-${++seq}`;
    const reply = wait<RpcFrame>(`rpc:${id}`);
    write({ id, method, params });
    return reply;
  }
  return {
    rpc, unexpected, history,
    async prompt(params: object) {
      const turnId = `fixture-turn-${seq + 1}`;
      const end = wait<AgentEventEnvelope>(`turn:${turnId}`);
      // Observe boundary errors even when assertion on the acknowledgement fails.
      void end.catch(() => undefined);
      const reply = await rpc("agent.prompt", { ...params, sessionId, turnId, content: `Inspect fixture turn ${turnId}.` });
      expect(reply.error).toBeUndefined();
      expect(reply.result).toEqual({ accepted: true, turnId });
      expect((await end).event).toMatchObject({ type: "agent_end" });
    },
    async close() {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      output.close();
    },
  };
}

it("validates the same versioned JSON contract used by the sidecar", () => {
  const { entries, textBytes, totalBytes } = PROMPT_BASELINE_LIMITS;
  const maxText = "界".repeat(Math.floor(textBytes / 3)) + "x";
  expect(new TextEncoder().encode(maxText)).toHaveLength(textBytes);
  expect(totalBytes).toBe(4 * textBytes);
  expect(isPromptBaseline({ version: 1, overrides: { "Future.layout_v2": "", shell: maxText } })).toBe(true);
  expect(isPromptBaseline({ version: 1, overrides: {}, replacement: "" })).toBe(true);
  expect(isPromptBaseline({ version: 1, overrides: { a: maxText, b: maxText, c: maxText }, replacement: maxText })).toBe(true);
  for (const invalid of [
    { version: 2, overrides: {} }, { version: 1 }, { version: 1, overrides: [] },
    { version: 1, overrides: {}, replacement: null }, { version: 1, overrides: {}, extra: true },
    { version: 1, overrides: { shell: false } }, { version: 1, overrides: { shell: `${maxText}x` } },
    { version: 1, overrides: { a: maxText, b: maxText, c: maxText, d: "x" }, replacement: maxText },
    { version: 1, overrides: Object.fromEntries(Array.from({ length: entries + 1 }, (_, i) => [`x${i}`, ""])) },
    { version: 1, overrides: { shell: "\uD800" } },
    ...["__proto__", "constructor", "prototype", "1missing", "x".repeat(65), "非ASCII", "workflow\n"].map((id) => ({ version: 1, overrides: { [id]: "" } })),
  ]) expect(isPromptBaseline(invalid)).toBe(false);
  const ids = PROMPT_BASELINE_SECTIONS.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(PROMPT_BASELINE_SECTIONS.every(({ text, condition }) => text.length && condition.length)).toBe(true);
});

it("projects launch, edit, blank, reset and whole replacement over NDJSON and real provider HTTP", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-baseline-wire-"));
  const requests: ProviderRequest[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body) as ProviderRequest);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: finished }, finish_reason: null }] })}`,
      'data: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
    ].join("\n\n") + "\n\n");
  });
  let sidecar: Awaited<ReturnType<typeof sidecarFixture>> | undefined;
  try {
    await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback fixture address");
    sidecar = await sidecarFixture(root);
    const config = {
      mode: "agent", thinkingLevel: "off", // Agent's supported launch fallback needs no mode snapshot.
      autoContinueUnfinishedTodos: false,
      commandShell: { id: "windows-pwsh", label: "Fixture PowerShell", dialect: "powershell", available: true, isDefault: true },
      scratchDir: root,
      provider: { id: "fixture", name: "Fixture", modelId: "fixture-model", apiKey: "", authKind: "none",
        baseUrl: `http://127.0.0.1:${address.port}/v1`, apiStyle: "chat_completions",
        supportsReasoning: false, supportedThinkingLevels: ["off"] },
      customSystemPrompt: { append: "FILE APPENDIX" },
      projectInstructions: { entries: [{ source: "AGENTS.md", content: "EXTERNAL PROJECT RULES" }] },
      projectMemory: "EXTERNAL PROJECT MEMORY",
      pluginSkills: [{ id: "fixture/notes", name: "EXTERNAL SKILL" }],
      pluginTools: [{ name: "plugin_fixture_notes", description: "EXTERNAL TOOL", parameters: { type: "object", properties: {} } }],
    };
    const send = async (patch = {}) => {
      const before = requests.length;
      await sidecar!.prompt({ ...config, ...patch });
      expect(requests).toHaveLength(before + 1);
      return requests.at(-1)!.messages.filter(({ role }) => role === "system" || role === "developer")
        .map(({ content }) => content).join("\n\n");
    };
    const legacy = await send();
    const workflow = "Complete the requested work and relevant checks without expanding scope.";
    const fileReferences = "File references: when citing a real local file";
    const agentMode = "You are operating in Agent mode.";
    const external = ["FILE APPENDIX", "EXTERNAL PROJECT RULES", "EXTERNAL PROJECT MEMORY", "EXTERNAL SKILL"];
    expect(legacy).toMatch(/^You are PI-Desktop, a coding agent\./);
    const order = [workflow, fileReferences, "Shell commands run through Fixture PowerShell (windows-pwsh).",
      "EXTERNAL SKILL", "FILE APPENDIX", "# On-demand tools", "- plugin_fixture_notes: EXTERNAL TOOL",
      "EXTERNAL PROJECT RULES", "EXTERNAL PROJECT MEMORY", `\`${root}\` (in Bash: $env:PI_SCRATCH_DIR)`,
      'Model ID: "fixture-model"', agentMode].map((part) => legacy.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(legacy).not.toContain("Use native cmd.exe syntax");
    expect(legacy).not.toContain("## Delegation");
    expect(legacy).not.toContain("Isolated session");
    const toolNames = () => requests.at(-1)!.tools?.map(({ function: tool }) => tool.name);
    const legacyTools = toolNames();
    expect(legacyTools).toContain("ToolSearch");
    expect(legacyTools).toContain("Write");
    const persistedLegacy = [...sidecar.history.values()].find(row => row.modelSystem?.messageJson.includes(workflow));
    expect(persistedLegacy).toBeDefined();
    const persistedLegacyCopy = structuredClone(persistedLegacy);

    const edited = await send({ promptBaseline: { version: 1, overrides: {
      workflow: "EDITED WORKFLOW", "file-references": "", "shell-posix": "INACTIVE DIALECT",
      "shell-powershell": "EDITED POWERSHELL", "model-identity": "BOUND {{providerId}} / {{modelId}}",
      "optional-tools": "FIND {{toolSearchName}}\n{{toolEntries}}", "mode-agent": "EDITED AGENT MODE", future: "INERT FUTURE",
    } } });
    for (const marker of ["EDITED WORKFLOW", "EDITED POWERSHELL", 'BOUND "fixture" / "fixture-model"', "FIND ToolSearch\n-", "EXTERNAL TOOL", "EDITED AGENT MODE"]) expect(edited).toContain(marker);
    for (const marker of [workflow, fileReferences, "INACTIVE DIALECT", "INERT FUTURE", agentMode]) expect(edited).not.toContain(marker);
    expect(toolNames()).toEqual(legacyTools);

    const invalid = await sidecar.rpc("agent.prompt", { ...config, sessionId, promptBaseline: { version: 2, overrides: {} } });
    expect(invalid.error).toMatchObject({ code: -32602, data: { errorCode: "INVALID_PARAMS" } });
    expect(requests).toHaveLength(2);
    const reset = await send({ promptBaseline: { version: 1, overrides: {} } });
    expect(reset).toBe(legacy);
    expect(sidecar.history.get(persistedLegacy!.id)).toEqual(persistedLegacyCopy);

    const selected = await send({ persona });
    expect(selected).toMatch(/^SELECTED PERSONA BODY\n\n# Session persona precedence/);
    const suppressed = await send({ persona, promptBaseline: { version: 1, overrides: { "persona-precedence": "" } } });
    expect(suppressed).toMatch(/^SELECTED PERSONA BODY\n\nComplete the requested work/);
    expect(suppressed).not.toContain("Session persona precedence");
    expect(suppressed).toContain(agentMode);

    const whole = await send({ persona, promptBaseline: { version: 1, overrides: { workflow: "UNUSED OVERRIDE" }, replacement: "WHOLE BASELINE {{modelId}}" } });
    expect(whole).toMatch(/^SELECTED PERSONA BODY\n\nWHOLE BASELINE \{\{modelId\}\}/);
    for (const marker of external) expect(whole).toContain(marker);
    for (const marker of [workflow, fileReferences, agentMode, "Session persona precedence", "# On-demand tools", "Current runtime model identity", "UNUSED OVERRIDE"]) expect(whole).not.toContain(marker);
    expect(toolNames()).toEqual(legacyTools);

    const blank = await send({ customSystemPrompt: { replace: "EXPLICIT SYSTEM FILE", append: "FILE APPENDIX" },
      promptBaseline: { version: 1, overrides: {}, replacement: "" } });
    expect(blank).toMatch(/^EXPLICIT SYSTEM FILE/);
    expect(blank).not.toContain("WHOLE BASELINE");
    for (const marker of external) expect(blank).toContain(marker);
    expect(sidecar.unexpected).toEqual([]);
    await sidecar.rpc("agent.disposeSession", { sessionId });
  } finally {
    await sidecar?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});