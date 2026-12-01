import { CALL_TRACE_LIMITS, type CallTraceEntry, type CallTraceReadResult } from "@pi-desktop/shared";

type SourceMatch = { keys: string[]; scope: "whole" | "part" | "ambiguous" };
type Instruction = {
  path: string;
  text: string | null;
  sectionKey?: string;
  matches?: SourceMatch[];
};
type Tool = { path: string; name: string; removed?: boolean };
type SentInstructions = {
  state: "available" | "empty" | "unsupported" | "truncated" | "unavailable" | "evicted";
  source?: "http-body" | "adapter-onPayload";
  relay?: boolean;
  instructions: Instruction[];
  tools: Tool[];
  redacted: boolean;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Read only the existing, already-scrubbed request envelope. Field paths are evidence;
 * headings in flattened strings are not reliable provenance. */
export function readSentInstructions(format: CallTraceEntry["format"], result: CallTraceReadResult): SentInstructions {
  const view: SentInstructions = {
    state: result.state === "complete" ? "unsupported" : result.state,
    instructions: [], tools: [], redacted: false,
  };
  if (result.state === "unavailable" || result.state === "evicted" || format !== "json" ||
      result.body === null || result.body.length > CALL_TRACE_LIMITS.maxEntryKiB.max * 1024) return view;
  let envelope: Record<string, unknown> | undefined;
  try { envelope = record(JSON.parse(result.body)); } catch { return view; }
  if (envelope?.source === "http-body") view.source = "http-body";
  else if (envelope?.source === "adapter-onPayload" && envelope.wireBodyObserved === false) view.source = "adapter-onPayload";
  else return view;
  const payload = record(envelope.payload);
  if (!payload) return view;

  let unreadable = false;
  const text = (value: unknown, path: string, sectionKey?: string) => {
    if (typeof value === "string") {
      if (result.state === "truncated" && value === "[omitted]") return;
      if (value.length > 0) view.instructions.push({ path, text: value, sectionKey });
    } else if (value === null && sectionKey !== undefined) {
      view.instructions.push({ path, text: null, sectionKey });
    } else unreadable = true;
  };
  const tool = (value: unknown, path: string, removed?: boolean) => {
    const definition = record(value);
    const name = record(definition?.function)?.name ?? definition?.name ?? definition?.type;
    if (typeof name === "string" && name.length > 0) view.tools.push({ name, path, removed });
  };
  const tools = (value: unknown, path: string, removed?: boolean) => {
    if (Array.isArray(value)) value.forEach((item, i) => tool(item, `${path}[${i}]`, removed));
  };
  const content = (value: unknown, path: string) => {
    if (!Array.isArray(value)) { text(value, path); return; }
    value.forEach((item, i) => {
      const block = record(item);
      const at = `${path}[${i}]`;
      if (block?.type === "tool_addition") tool(record(block.tool)?.definition, `${at}.tool.definition`);
      else if (block?.type === "tool_removal") tool(block.tool, `${at}.tool`, true);
      else if (block?.type === "text" || block?.type === "input_text") text(block.text, `${at}.text`);
      else unreadable = true;
    });
  };
  const messages = (items: unknown[], field: string, pi = false) => {
    items.forEach((item, i) => {
      const message = record(item);
      const at = `${field}[${i}]`;
      if (!message) { unreadable = true; return; }
      // These Responses input items carry declarations, not developer text.
      if (field === "input" && (message.type === "additional_tools" || message.type === "tool_search_output")) {
        tools(message.tools, `${at}.tools`);
        return;
      }
      if (message.role !== "developer" && message.role !== "system") return;
      if (field === "input" && message.type !== undefined && message.type !== "message") { unreadable = true; return; }
      tools(message.tools, `${at}.tools`);
      if (message.content !== undefined || !Array.isArray(message.tools)) content(message.content, `${at}.content`);
      if (!pi) return;
      tools(message.toolsAdded, `${at}.toolsAdded`);
      tools(message.toolsRemoved, `${at}.toolsRemoved`, true);
      const sections = record(message.sections);
      if (sections) {
        for (const [key, value] of Object.entries(sections)) text(value, `${at}.sections[${JSON.stringify(key)}]`, key);
      } else if (message.sections !== undefined) unreadable = true;
    });
  };
  const geminiParts = (value: unknown, path: string) => {
    if (!Array.isArray(value)) { text(value, path); return; }
    value.forEach((part, i) => {
      if (typeof part === "string") text(part, `${path}[${i}]`);
      else text(record(part)?.text, `${path}[${i}].text`);
    });
  };

  // Interpret only the observed forms. Dedicated leading fields precede role messages;
  // the relative order of array elements and of Pi's named sections comes from the capture.
  const context = record(payload.context);
  if (Array.isArray(context?.messages)) {
    view.relay = true;
    if (context.systemPrompt !== undefined) text(context.systemPrompt, "context.systemPrompt");
    tools(context.tools, "context.tools");
    messages(context.messages, "context.messages", true);
  } else if (Array.isArray(payload.contents)) {
    const config = record(payload.config);
    const path = payload.systemInstruction !== undefined ? "systemInstruction"
      : payload.system_instruction !== undefined ? "system_instruction" : "config.systemInstruction";
    const instruction = path === "config.systemInstruction" ? config?.systemInstruction : payload[path];
    const parts = record(instruction)?.parts;
    if (instruction !== undefined) {
      if (parts !== undefined) geminiParts(parts, `${path}.parts`);
      else if (record(instruction)?.text !== undefined) text(record(instruction)?.text, `${path}.text`);
      else geminiParts(instruction, path);
    }
    const declarations = payload.tools !== undefined ? payload.tools : config?.tools;
    const toolPath = payload.tools !== undefined ? "tools" : "config.tools";
    if (Array.isArray(declarations)) declarations.forEach((group, i) => {
      for (const [key, value] of Object.entries(record(group) ?? {})) {
        const at = `${toolPath}[${i}].${key}`;
        if (key === "functionDeclarations" || key === "function_declarations") tools(value, at);
        else if (record(value)) view.tools.push({ path: at, name: key });
      }
    });
  } else if (Array.isArray(payload.input) || typeof payload.input === "string" || typeof payload.instructions === "string") {
    if (payload.instructions !== undefined && payload.instructions !== null) text(payload.instructions, "instructions");
    tools(payload.tools, "tools");
    if (Array.isArray(payload.input)) messages(payload.input, "input");
    else if (payload.input !== undefined && typeof payload.input !== "string") unreadable = true;
  } else if (Array.isArray(payload.messages)) {
    if (payload.system !== undefined) content(payload.system, "system");
    tools(payload.tools, "tools");
    messages(payload.messages, "messages");
  } else return view;

  if (result.state === "complete") {
    view.state = unreadable ? "unsupported" : view.instructions.length ? "available" : "empty";
    if (Array.isArray(envelope.instructionSourceMatches)) {
      const byPath = new Map(view.instructions.map(part => [part.path, part]));
      for (const item of envelope.instructionSourceMatches.slice(0, 64)) {
        const match = record(item);
        const { path, scope, keys } = match ?? {};
        if (typeof path !== "string" || (scope !== "whole" && scope !== "part" && scope !== "ambiguous") ||
            !Array.isArray(keys) || keys.length === 0 || keys.length > 64 ||
            !keys.every((key): key is string => typeof key === "string" && key.length > 0 && key.length <= 160)) continue;
        const part = byPath.get(path);
        if (part && part.text !== null) (part.matches ??= []).push({ scope, keys });
      }
    }
  }
  const redacted = (s?: string | null) => s?.includes("[REDACTED]") === true;
  view.redacted = view.instructions.some(part => redacted(part.text) || redacted(part.sectionKey)) ||
    view.tools.some(item => redacted(item.name) || redacted(item.path));
  return view;
}
