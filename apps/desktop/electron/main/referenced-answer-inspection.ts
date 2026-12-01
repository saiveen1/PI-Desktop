import { CALL_TRACE_LIMITS, normalizeProjectPath, type CallTraceEntry, type CallTraceReadResult, type SessionDetail } from "@pi-desktop/shared";
import type { HostProcess } from "./host-process";

type Host = Pick<HostProcess, "call">;
type Target = { sessionId: string; messageId: string; turnId: string };
type Query = { entryId?: string; pointer?: string; offset?: number; view?: "directory" | "entry" | "answer" };
type Evidence = Record<string, unknown>;
const MAX_RESULT = 4096;
const ANSWER_LIMIT = 8192;
const MAX_BODY = CALL_TRACE_LIMITS.maxEntryKiB.max * 1024;
const states = new Set(["complete", "truncated", "unavailable", "evicted"]);
const kinds = new Set(["request", "response", "stream", "raw", "toolCall", "toolResult", "error"]);
const metadataStrings = new Set(["model", "modelId", "provider", "source", "name", "type", "role", "status", "stopReason", "reasoning_effort", "service_tier"]);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === "string" && v.length <= 256 && !!v.trim() && Buffer.byteLength(v) <= 256;
const localId = (v: string) => id(v) && !/^(?:remote|native-pi|native|pi-native):/u.test(v);

class InspectionError extends Error {}
function invalid(): never { throw new InspectionError("Invalid inspection query or offset."); }
function denied(): never { throw new InspectionError("Referenced answer inspection is unavailable."); }

async function checkConsent(host: Host) {
  const settings = await host.call<{ callTrace?: { allowReferencedInspection?: boolean } }>("settings.get");
  if (settings?.callTrace?.allowReferencedInspection !== true) denied();
}

async function readLocal(host: Host, sessionId: string, position: string | number = 0, contentLimit = 1) {
  // A zero endpoint requests destination metadata without reading its latest message.
  const { session } = await host.call<{ session: SessionDetail | null }>("session.get", {
    id: sessionId, messageLimit: 1, contentLimit, ...(typeof position === "string" ? { messageAround: position } : { messageBefore: position }),
  });
  if (!session || session.id !== sessionId || (session.source !== undefined && session.source !== "desktop") ||
    session.remoteWorkspace != null || session.remoteHostKey != null || session.remoteProjectId != null ||
    ("deletedAt" in session && session.deletedAt != null) || (session.projectPath != null && typeof session.projectPath !== "string")) denied();
  return session;
}

async function ownership(host: Host, destination: string, target: Target, contentLimit: number, messageEnd?: number) {
  const [source, other] = await Promise.all([
    readLocal(host, target.sessionId, messageEnd ?? target.messageId, contentLimit),
    destination === target.sessionId ? undefined : readLocal(host, destination),
  ]);
  const project = normalizeProjectPath(source.projectPath);
  if (other && (!project || normalizeProjectPath(other.projectPath) !== project)) denied();
  // Host stamps turnId via messages JOIN turns on BOTH session and message id.
  // A caller grant is still required; runDiagnostics and message content are not proof.
  const message = source.messages.find(row => row.id === target.messageId);
  if (!message || message.role !== "assistant" || message.turnId !== target.turnId || message.parentToolCallId != null ||
    message.nestedParentToolCallId != null || message.agentName != null || message.toolCallId != null || message.modelSystem != null ||
    message.status === "streaming" || typeof message.content !== "string") denied();
  // Focused reads may include uncapped search-hit text. Drop that RPC payload
  // here; use the physical cursor for a bounded, identity-checked delivery read.
  if (source.messageEnd !== undefined && (!Number.isSafeInteger(source.messageEnd) || source.messageEnd < 1)) denied();
  const prefix = contentLimit === ANSWER_LIMIT ? Array.from(message.content.slice(0, ANSWER_LIMIT * 2)).slice(0, ANSWER_LIMIT) : [];
  return { prefix, project, messageEnd: source.messageEnd };
}

function pointerParts(pointer: string | undefined): string[] {
  if (pointer === undefined || pointer === "") return [];
  if (typeof pointer !== "string" || pointer.length > 1024 || !pointer.startsWith("/") || /~(?![01])/u.test(pointer)) invalid();
  const parts = pointer.slice(1).split("/");
  if (parts.length > 32) invalid();
  return parts.map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function select(value: unknown, parts: string[]): unknown {
  for (const part of parts) {
    if (Array.isArray(value)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(part) || !Object.hasOwn(value, part)) return undefined;
      value = value[Number(part)];
    } else if (object(value) && Object.hasOwn(value, part)) value = value[part];
    else return undefined;
  }
  return value;
}

// Offsets for text are UTF-16 indices. Never manufacture a split surrogate, and
// budget the escaped JSON, not JS characters or just the underlying UTF-8 text.
function textPage(value: string, offset: number): Evidence {
  if (offset > value.length || (offset > 0 && (value.codePointAt(offset - 1) ?? 0) > 0xffff)) invalid();
  let end = offset, used = 0;
  while (end < value.length) {
    const char = String.fromCodePoint(value.codePointAt(end)!);
    used += bytes(char) - 2;
    if (used > 3000) break;
    end += char.length;
  }
  return { type: "string", text: value.slice(offset, end), offset, length: value.length, nextOffset: end < value.length ? end : null };
}

// Project one level only. Keys stay data, never writable object property names.
// In particular, request histories, instructions and tool schemas are not expanded.
function shape(value: Record<string, unknown> | unknown[], offset: number): Evidence {
  const array = Array.isArray(value);
  const keys = array ? [] : Object.keys(value);
  const length = array ? value.length : keys.length;
  if (offset > length) invalid();
  const fields: Evidence[] = [];
  let used = 0;
  for (let i = offset; i < length && fields.length < 12; i++) {
    const key = array ? String(i) : keys[i]!;
    const child: unknown = Array.isArray(value) ? value[i] : value[key];
    const field: Evidence = { name: key.slice(0, 96), type: child === null ? "null" : Array.isArray(child) ? "array" : typeof child };
    if (key.length > 96) field.nameClipped = true;
    if (Array.isArray(child) || typeof child === "string") field.length = child.length;
    if (!array && (child === null || typeof child === "boolean" || (typeof child === "number" && Number.isFinite(child)) ||
      (typeof child === "string" && metadataStrings.has(key) && child.length <= 96))) field.value = child;
    used += bytes(field) + 1;
    if (fields.length && used > 1300) break;
    fields.push(field);
  }
  const end = offset + fields.length;
  return { type: array ? "array" : "object", length, fields, offset, nextOffset: end < length ? end : null };
}

function entryEvidence(result: CallTraceReadResult, parts: string[], offset: number): Evidence {
  const { state, body } = result;
  if (!states.has(state)) denied();
  if (state === "unavailable" || state === "evicted") return { state, evidence: null };
  if (typeof body !== "string" || body.length > MAX_BODY || Buffer.byteLength(body) > MAX_BODY) denied();
  let root: unknown;
  try { root = JSON.parse(body); }
  catch {
    // readCallTrace does not return the format. A clipped JSON envelope is not
    // a plain-text answer and cannot support claims about missing fields.
    if (/^\s*(?:\[|\{|")/u.test(body)) return { state, representation: "unparseable", evidence: null };
    root = body;
  }
  const source = object(root) && typeof root.source === "string" && root.source.length <= 96 ? root.source : undefined;
  const provenance = { state, source: source ?? null,
    ...(object(root) && typeof root.wireBodyObserved === "boolean" ? { wireBodyObserved: root.wireBodyObserved } : {}) };
  const selected = select(root, parts);
  if (selected === undefined) return { ...provenance, found: false, lookupScope: "retained-body" };
  let evidence: Evidence;
  if (typeof selected === "string") evidence = textPage(selected, offset);
  else if (object(selected) || Array.isArray(selected)) {
    evidence = shape(selected, offset);
    if (!parts.length && object(selected) && object(selected.payload)) evidence.payload = shape(selected.payload, 0);
  } else {
    if (offset || (typeof selected === "number" && !Number.isFinite(selected))) invalid();
    evidence = { type: selected === null ? "null" : typeof selected, value: selected };
  }
  return { ...provenance, found: true, evidence };
}

function directoryPage(entries: CallTraceEntry[], offset: number): Evidence {
  if (!Array.isArray(entries)) denied();
  if (offset > entries.length) invalid();
  const page: CallTraceEntry[] = [];
  let used = 0;
  for (let i = offset; i < entries.length && page.length < 16; i++) {
    const { id: key, kind, attempt, at, format, state } = entries[i]!;
    if (!id(key) || !kinds.has(kind) || !states.has(state) || (format !== "json" && format !== "text") ||
      !Number.isSafeInteger(attempt) || attempt < 0 || !Number.isSafeInteger(at)) denied();
    const row = { id: key, kind, attempt, at, format, state };
    used += bytes(row) + 1;
    if (used > 3600) break;
    page.push(row);
  }
  const end = offset + page.length;
  return { entries: page, total: entries.length, offset, nextOffset: end < entries.length ? end : null };
}

/** Internal only. Caller resolves the opaque grant and rejects its active turn;
 * self references are valid for an earlier turn. No session chooser or search. */
export async function inspectReferencedAnswer(host: Host, destinationSessionId: string, target: Target, query: Query): Promise<Evidence> {
  try {
    if (!object(query) || !object(target)) invalid();
    const { sessionId, messageId, turnId } = target;
    const { entryId, pointer, offset = 0, view = entryId === undefined ? "directory" : "entry" } = query;
    if (!localId(destinationSessionId) || !localId(sessionId) || !id(messageId) || !id(turnId)) denied();
    if (!Number.isSafeInteger(offset) || offset < 0 || !["answer", "entry", "directory"].includes(view) ||
      (view === "entry" ? !id(entryId) : entryId !== undefined || pointer !== undefined) ||
      Object.keys(query).some(key => !["view", "entryId", "offset", "pointer"].includes(key))) invalid();
    const parts = pointerParts(pointer);
    await checkConsent(host);
    const scope = { sessionId, messageId, turnId };
    const current = await ownership(host, destinationSessionId, scope, 1);
    let evidence: Evidence = {};
    if (view === "entry") {
      // Host verifies live session/turn ownership and selects this (turn,id)
      // pair in a transaction. A directory read cannot add authority here.
      evidence = entryEvidence(await host.call<CallTraceReadResult>("session.readCallTrace", { sessionId, turnId, id: entryId }), parts, offset);
    } else if (view === "directory") {
      const { entries } = await host.call<{ entries: CallTraceEntry[] }>("session.listCallTrace", { sessionId, turnId });
      evidence = directoryPage(entries, offset);
    }
    const verified = await ownership(host, destinationSessionId, scope, view === "answer" ? ANSWER_LIMIT : 1, current.messageEnd);
    if (verified.project !== current.project) denied();
    if (view === "answer") {
      const { prefix } = verified;
      evidence = { source: "transcript-display-preview", hostContentLimit: ANSWER_LIMIT, mayBeClipped: prefix.length === ANSWER_LIMIT,
        evidence: textPage(prefix.join(""), offset) };
    }
    await checkConsent(host);
    const result = { view, untrusted: true, ...evidence };
    if (bytes(result) > MAX_RESULT) denied();
    return result;
  } catch (error) {
    if (error instanceof InspectionError) throw error;
    // Host errors (including parse/transport failures) can contain stored data.
    return denied();
  }
}
