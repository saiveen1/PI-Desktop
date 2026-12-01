import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const jsx = (type, props, key) => ({ type, props, key });
const nodes = (node) => node && typeof node === "object" ? [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)] : [];
const find = (tree, type, predicate = () => true) => nodes(tree).find((node) => node.type === type && predicate(node));
const button = (tree, label) => find(tree, "Button", (node) => node.props.children === label);

function fixture() {
  const sections = [{ id: "identity", placement: "base", text: "default", condition: "always" }];
  let settings = { promptBaseline: { version: 1, overrides: {} }, theme: "dark" };
  let cursor = 0;
  const hooks = [];
  const react = {
    useState(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = initial; return [hooks[i], (value) => { hooks[i] = value; }]; },
    useRef(initial) { return react.useState({ current: initial })[0]; },
  };
  const source = readFileSync(new URL("../src/features/settings/PromptBaselineSettings.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  const writer = { promptBaseline: async (change) => { settings = { ...settings, promptBaseline: change(structuredClone(settings.promptBaseline)) }; } };
  new Function("require", "exports", "module", code)((id) => {
    if (id === "react") return react;
    if (id === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (id === "react-i18next") return { useTranslation: () => ({ t: (key) => key, i18n: { language: "en" } }) };
    if (id === "@pi-desktop/shared") return { PROMPT_BASELINE_SECTIONS: sections, isPromptBaseline: (v) => v.version === 1 };
    if (id.endsWith("app-store")) return { useAppStore: (select) => select({ settings }) };
    if (id.endsWith("save-settings")) return { settingsWriter: writer };
    if (id.endsWith(".css")) return {};
    return Object.fromEntries(["Button", "Field", "Textarea", "SettingsCard", "SettingsMenuSelect"].map((name) => [name, name]));
  }, module.exports, module);
  return { render: () => { cursor = 0; return module.exports.PromptBaselineSettings(); }, get: () => settings, set: (value) => { settings = value; } };
}

test("baseline editor saves blank, restores default, and rejects stale drafts", async () => {
  const f = fixture();
  let tree = f.render();
  assert.equal(find(tree, "Textarea").props.value, "default");
  button(tree, "promptBaseline.blank").props.onClick();
  tree = f.render();
  await button(tree, "common.save").props.onClick();
  tree = f.render();
  assert.equal(f.get().promptBaseline.overrides.identity, "");
  assert.equal(find(find(tree, "details"), "pre").props.children, "default", "inspecting shipped text never resets the saved blank");
  await button(tree, "promptBaseline.reset").props.onClick();
  tree = f.render();
  assert.equal(find(tree, "Textarea").props.value, "default");
  find(tree, "Textarea").props.onChange({ target: { value: "draft" } });
  f.set({ ...f.get(), promptBaseline: { version: 1, overrides: { identity: "other" } } });
  tree = f.render();
  await button(tree, "common.save").props.onClick();
  tree = f.render();
  assert.equal(f.get().promptBaseline.overrides.identity, "other");
  assert.equal(find(tree, "Textarea").props.value, "draft");
  assert.ok(find(tree, "p", (node) => node.props.role === "alert"));
});

test("every catalog section has localized labels and conditions in every locale", () => {
  const load = (file) => {
    const source = readFileSync(new URL(`../../../packages/i18n/src/locales/${file}.ts`, import.meta.url), "utf8");
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    const module = { exports: {} };
    new Function("exports", "module", code)(module.exports, module);
    return Object.values(module.exports)[0];
  };
  const sets = [load("prompt-baseline-sections"), load("prompt-baseline-delegate"), load("prompt-baseline-mode")];
  const shared = readFileSync(new URL("../../../packages/shared/src/prompt-baseline.ts", import.meta.url), "utf8");
  const delegates = readFileSync(new URL("../../../packages/shared/src/prompt-baseline-delegate.ts", import.meta.url), "utf8");
  const ids = [...shared.matchAll(/\{ id: "([^"]+)"/g), ...delegates.matchAll(/child\("([^"]+)"/g)].map((match) => match[1]);
  for (const locale of ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"]) {
    const entries = Object.assign({}, ...sets.map((set) => set[locale]));
    for (const id of ids) {
      assert.ok(entries[id]?.label, `${locale}: missing label for ${id}`);
      assert.ok(entries[id]?.condition, `${locale}: missing condition for ${id}`);
    }
  }
  assert.equal(sets[0]["zh-CN"]["persona-precedence"].label, "人设优先级");
});

test("overview opens and shows saved text rather than an unsaved draft", () => {
  const f = fixture();
  let tree = f.render();
  assert.equal(button(tree, "promptBaseline.overview").props["aria-expanded"], false);
  assert.equal(find(tree, "pre"), undefined);
  find(tree, "Textarea").props.onChange({ target: { value: "unsaved draft" } });
  tree = f.render();
  button(tree, "promptBaseline.overview").props.onClick();
  tree = f.render();
  assert.equal(button(tree, "promptBaseline.overview").props["aria-expanded"], true);
  assert.match(find(tree, "pre").props.children, /default/);
  assert.doesNotMatch(find(tree, "pre").props.children, /unsaved draft/);
  assert.match(find(tree, "pre").props.children, /promptBaseline.overviewDefault/);
});

test("whole replacement is independently saved and reset", async () => {
  const f = fixture();
  let tree = f.render();
  button(tree, "promptBaseline.replacement").props.onClick();
  tree = f.render();
  find(tree, "Textarea").props.onChange({ target: { value: "replacement" } });
  tree = f.render();
  await button(tree, "common.save").props.onClick();
  tree = f.render();
  assert.equal(f.get().promptBaseline.replacement, "replacement");
  await button(tree, "promptBaseline.reset").props.onClick();
  assert.equal(f.get().promptBaseline.replacement, undefined);
});
