import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const alias = {
  "@pi-desktop/i18n": join(root, "packages/i18n/src"),
  "@pi-desktop/shared": join(root, "packages/shared/src"),
};
const body = (payload, source = "http-body", extra = {}) => ({ state: "complete", body: JSON.stringify({ source,
  ...(source === "adapter-onPayload" ? { wireBodyObserved: false } : {}), payload, ...extra,
}) });

test("projects observed provider instruction fields without treating tool or conversation content as instructions", async () => {
  const { outputFiles } = await build({
    entryPoints: [join(root, "apps/desktop/src/features/chat/transcript/sent-instructions.ts")],
    bundle: true, write: false, platform: "node", format: "esm",
    alias: { "@pi-desktop/shared": join(root, "packages/shared/src/call-trace.ts") },
  });
  const { readSentInstructions } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
  const read = (payload, source, extra) => readSentInstructions("json", body(payload, source, extra));
  const text = (view) => view.instructions.map(({ text }) => text);

  const chat = read({ model: "fixture", messages: [
    { role: "system", content: "Outer  \n\n Updated system prompt section \"not-a-key\":" },
    { role: "user", content: "User message" },
    { role: "system", tools: [{ type: "function", function: { name: "Find", description: "Tool schema text" } }] },
    { role: "developer", content: [{ type: "text", text: "Continuation" }] },
    { role: "tool", content: "Tool result" },
  ] });
  assert.deepEqual(text(chat), ['Outer  \n\n Updated system prompt section "not-a-key":', "Continuation"]);
  assert.equal(chat.instructions[0].sectionKey, undefined);
  assert.equal(chat.instructions[0].matches, undefined);
  assert.deepEqual(chat.tools.map(({ name }) => name), ["Find"]);

  const codex = read({ model: "fixture", instructions: "Leading", input: [
    { role: "developer", type: "message", content: [{ type: "input_text", text: "Developer block" }] },
    { role: "developer", type: "additional_tools", tools: [{ type: "function", name: "Check" }] },
    { type: "function_call_output", output: "Never an instruction" },
  ], tools: [{ type: "web_search" }] }, "http-body", {
    instructionSourceMatches: [
      { path: "input[0].content[0].text", scope: "part", keys: ["APPEND_SYSTEM.md"] },
      { path: "input[1].tools", scope: "whole", keys: ["must not appear"] },
    ],
  });
  assert.deepEqual(text(codex), ["Leading", "Developer block"]);
  assert.deepEqual(codex.instructions[1].matches, [{ scope: "part", keys: ["APPEND_SYSTEM.md"] }]);
  assert.deepEqual(codex.tools.map(({ name }) => name), ["web_search", "Check"]);

  const anthropic = read({ model: "fixture", system: [{ type: "text", text: "Initial" }, { type: "text", text: "Second" }], messages: [
    { role: "user", content: "Question" },
    { role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "Old" } },
      { type: "text", text: "Later" }, { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "New" } } }] },
  ] });
  assert.deepEqual(text(anthropic), ["Initial", "Second", "Later"]);
  assert.deepEqual(anthropic.tools.map(({ name, removed }) => [name, removed]), [["Old", true], ["New", undefined]]);
  assert.deepEqual(text(read({ system: "Plain system", messages: [] })), ["Plain system"]);

  const gemini = read({ model: "fixture", contents: [{ role: "user", parts: [{ text: "Not system" }] }],
    config: { systemInstruction: "Adapter instruction", tools: [{ functionDeclarations: [{ name: "Read" }] }] } }, "adapter-onPayload");
  assert.equal(gemini.source, "adapter-onPayload");
  assert.equal(gemini.instructions[0].path, "config.systemInstruction");
  assert.deepEqual(gemini.tools.map(({ name }) => name), ["Read"]);
  assert.deepEqual(text(read({ contents: [], system_instruction: { parts: [{ text: "First" }, { text: "Second" }] } })), ["First", "Second"]);

  const relay = read({ model: "fixture", context: { messages: [
    { role: "system", content: "Baseline", sections: { project: "[REDACTED]", persona: "Persona" }, toolsAdded: [{ name: "Run" }] },
    { role: "system", content: "", sections: { project: null } },
  ] } });
  assert.equal(relay.relay, true);
  assert.equal(relay.redacted, true);
  assert.deepEqual(relay.instructions.map(({ sectionKey, text }) => [sectionKey, text]), [
    [undefined, "Baseline"], ["project", "[REDACTED]"], ["persona", "Persona"], ["project", null],
  ]);

  assert.equal(read({ messages: [{ role: "user", content: "No instruction" }], tools: [{ type: "web_search" }] }).state, "empty");
  assert.equal(read({ instructions: "", input: [] }).state, "empty");
  assert.equal(read({ unexpected: { system: "Do not guess" } }).state, "unsupported");
  assert.equal(readSentInstructions("json", { state: "complete", body: "broken JSON" }).state, "unsupported");
  assert.equal(readSentInstructions("json", { state: "evicted", body: null }).state, "evicted");
  assert.equal(readSentInstructions("json", { state: "unavailable", body: null }).state, "unavailable");
  assert.deepEqual(readSentInstructions("text", { state: "truncated", body: '{"source":' }).instructions, []);
  const partial = readSentInstructions("json", { ...body({ instructions: "Surviving prefix", input: [] }), state: "truncated" });
  assert.equal(partial.state, "truncated");
  assert.deepEqual(text(partial), ["Surviving prefix"]);
});

const requestFixtures = {
  one: body({ instructions: 'First <img src=x>\n  indented', input: [
    { type: "message", role: "user", content: "Private user text" },
    { type: "message", role: "developer", content: [{ type: "input_text", text: "Second [REDACTED]" }] },
  ], tools: [{ type: "function", name: "Read", description: "Private tool description" }] }, "http-body", {
    instructionSourceMatches: [{ path: "instructions", scope: "whole", keys: ["persona"] }],
  }),
  two: body({ contents: [], config: { systemInstruction: "Retry instruction" } }, "adapter-onPayload"),
  three: { body: '{"source":"http-body",', state: "truncated" },
};

test("Run details reveals actual instructions lazily for the selected attempt and preserves Model request", {
  timeout: 30_000,
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Isolated component fixture requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "sent-instructions-ui-"));
  try {
    await build({
      stdin: { resolveDir: join(root, "apps/desktop"), loader: "tsx", contents: `
        import { flushSync } from "react-dom";
        import { createRoot } from "react-dom/client";
        import i18n from "i18next";
        import { initReactI18next } from "react-i18next";
        import { catalogs } from "@pi-desktop/i18n";
        import { IPC } from "@pi-desktop/shared";
        import { RunStatusIndicator } from "./src/features/chat/transcript/RunStatusIndicator";
        import "./src/styles/tokens.css";
        import "./src/styles/base.css";
        import "./src/styles/ui-kit.css";
        import "./src/styles/messages.css";
        await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: catalogs.en } } });
        const records = ${JSON.stringify(requestFixtures)};
        const calls = [];
        const root = createRoot(document.getElementById("root"));
        window.piDesktop = { invoke: async (channel, input) => {
          if (channel === IPC.invoke.sessionListCallTrace) {
            calls.push(["list", input.sessionId, input.turnId]);
            return { ok: true, data: { entries: input.turnId === "old" ? [] : Object.entries(records).map(([id, entry], i) => ({
              id, kind: "request", attempt: i + 1, at: 1760000000000, format: i === 2 ? "text" : "json", state: entry.state,
            })) } };
          }
          if (channel === IPC.invoke.sessionReadCallTrace) {
            calls.push(["read", input.sessionId, input.turnId, input.id]);
            return { ok: true, data: records[input.id] };
          }
          throw Error("Unexpected channel " + channel);
        } };
        const settle = () => new Promise(ready => requestAnimationFrame(() => requestAnimationFrame(ready)));
        const render = (sessionId, turnId) => flushSync(() => root.render(<RunStatusIndicator summary label="Run details" trace={{ sessionId, turnId }} />));
        const button = (selector) => {
          const control = document.querySelector(selector);
          if (!control) throw Error("Missing " + selector);
          return control;
        };
        const click = (selector) => flushSync(() => button(selector).click());
        const trace = () => document.querySelector(".run-call-trace");
        const view = () => document.querySelector(".run-call-trace-instruction-view");
        const parts = () => [...view().querySelectorAll("pre")].map(node => node.textContent);
        const expect = (value, reason) => { if (!value) throw Error(reason); };
        window.probe = async () => {
          render("local", "selected");
          expect(!calls.length, "closed Run details must not fetch");
          click(".run-status-trigger"); await settle();
          click('[data-trace-attempt="1"]');
          expect(JSON.stringify(calls) === '[["list","local","selected"]]', "attempt expansion must not read bodies");
          const selector = "button.run-call-trace-instructions";
          expect(button(selector).textContent.includes("Actual instructions") && button(selector).getAttribute("aria-expanded") === "false", "the disclosure must be named and initially collapsed");
          button(selector).focus();
          click(selector); await settle();
          expect(document.activeElement === button(selector) && document.getElementById(button(selector).getAttribute("aria-controls")) === view(), "click must keep focus and expose the controlled content");
          expect(parts()[0] === "First <img src=x>\\n  indented" && parts()[1] === "Second [REDACTED]" && !view().querySelector("img"), "keep exact inert instruction text in provider order");
          expect(view().textContent.includes("Whole block matches: persona") && view().textContent.includes("redaction markers"), "render recorded provenance and redaction notice");
          expect(view().querySelector(".run-call-trace-instruction-tools").textContent.includes("Read") && !view().textContent.includes("Private user text") && !view().textContent.includes("Private tool description"), "separate declarations from instructions and history");
          const sample = view().querySelector("pre");
          const dark = getComputedStyle(sample).backgroundColor;
          document.documentElement.setAttribute("data-theme", "light");
          expect(dark !== getComputedStyle(sample).backgroundColor, "instruction text must follow the active theme");
          click('[data-trace-entry="one"]'); await settle();
          const source = [...trace().querySelectorAll("button")].find(node => node.textContent === "Show source");
          flushSync(() => source.click());
          expect(!view() && trace().querySelector("pre").textContent === records.one.body, "raw trace must preserve exact stored source");
          click('[data-trace-attempt="2"]');
          click(selector); await settle();
          expect(parts().join() === "Retry instruction" && view().textContent.includes("final wire request was not observed"), "retry must show its own adapter observation");
          click('[data-trace-attempt="3"]');
          click(selector); await settle();
          expect(!parts().length && view().textContent.includes("was truncated"), "truncated raw JSON must not be presented as a full instruction");
          expect(calls.filter(([kind]) => kind === "read").map(call => call[3]).join() === "one,one,two,three", "only selected request bodies may be read");
          render("local", "old");
          expect(!trace(), "changing turns must close the old trace");
          click(".run-status-trigger"); await settle();
          expect(trace().textContent.includes("Capture may have been off") && !trace().querySelector(selector), "empty historical trace must explain lack of retroactive capture");
          render("remote:other", "selected");
          click(".run-status-trigger"); await settle();
          expect(trace().textContent.includes("not available for remote conversations") && calls.filter(([kind]) => kind === "list").length === 2, "remote trace must remain unsupported and never call local IPC");
          return true;
        };`,
      },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" }, alias,
    });
    const css = join(temp, "renderer.css");
    await writeFile(css, (await readFile(css, "utf8")).replace(/@theme(?: inline)?\s*\{/g, ":root {"));
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><main class="main-pane"><div id="root"></div></main><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
      const { app, BrowserWindow } = require("electron");
      const path = require("node:path");
      app.setPath("userData", path.join(__dirname, "profile"));
      app.whenReady().then(async () => {
        const window = new BrowserWindow({ show: false, width: 900, height: 700,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
        try {
          await window.loadFile(path.join(__dirname, "index.html"));
          if (!await window.webContents.executeJavaScript("window.probe()")) throw Error("Probe returned false");
          app.exit(0);
        } catch (error) { console.error(error); app.exit(1); }
      });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.PI_DESKTOP_DATA_DIR;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 25_000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-10_000));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
