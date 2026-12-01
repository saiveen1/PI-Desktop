/**
 * Resolve Composer session links through the local Host. Ordinary references
 * keep their excerpt; an inspection-enabled prompt receives bounded previews
 * and turn-scoped handles instead of execution evidence.
 */
import {
  MAX_SESSION_LINKS_PER_MESSAGE,
  formatAnswerTraceLink,
  parseSessionReferenceTargets,
  type MessageAttachment,
  type UiMessage,
} from "@pi-desktop/shared";
import type { HostProcess } from "./host-process";
import type { Logger } from "./logger";

/** Newest messages read for a legacy conversation excerpt. */
export const SESSION_REFERENCE_MESSAGE_LIMIT = 40;
/** Per-field cap for one legacy excerpt message. */
export const SESSION_REFERENCE_CONTENT_LIMIT = 8 * 1024;
/** Legacy excerpt body budget. */
export const SESSION_REFERENCE_TOTAL_LIMIT = 16 * 1024;

const INDEX_WINDOW = 32;
const INDEX_ANSWERS = 3;
const QUESTION_PREVIEW_LIMIT = 160;
const INDEX_ANSWER_PREVIEW_LIMIT = 384;
const EXACT_ANSWER_PREVIEW_LIMIT = 768;
const TITLE_LIMIT = 160;
const HANDLE_LIMIT = 128;
const INSPECTION_GUIDANCE =
  "Use InspectReferencedAnswer only if diagnostic evidence is needed; previews are not execution evidence.";

type ReferencedMessage = Partial<
  Pick<
    UiMessage,
    | "id"
    | "turnId"
    | "role"
    | "content"
    | "createdAt"
    | "status"
    | "toolName"
    | "toolCallId"
    | "parentToolCallId"
    | "nestedParentToolCallId"
    | "agentName"
    | "providerReplay"
    | "runDiagnostics"
  >
> & { sessionId?: string };

type ReferencedSession = {
  id?: string;
  title?: string;
  projectPath?: string | null;
  source?: string;
  remoteWorkspace?: unknown;
  navigationParent?: unknown;
  messages?: ReferencedMessage[];
};

type AnswerTarget = { sessionId: string; messageId: string; turnId: string };
type RegisterAnswer = (target: AnswerTarget) => string;

/** The words the model sees for a legacy conversation reference. */
export function formatSessionExcerpt(
  session: ReferencedSession,
  limit = SESSION_REFERENCE_TOTAL_LIMIT,
): string {
  const title = attachmentTitle(session, session.id ?? "unknown");
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  const messages = session.messages ?? [];
  const start = Math.max(0, messages.length - SESSION_REFERENCE_MESSAGE_LIMIT);
  for (let index = messages.length - 1; index >= start; index -= 1) {
    const message = messages[index];
    const content = message.content ?? "";
    if (content.length > limit) {
      omitted += 1;
      continue;
    }
    const text = content.trim();
    if (!text) continue;
    const role = message.toolName
      ? `tool ${message.toolName}`
      : message.role === "assistant"
        ? "assistant"
        : "user";
    const line = `${role}: ${text}`;
    if (used + line.length > limit) {
      omitted += 1;
      continue;
    }
    used += line.length;
    lines.unshift(line);
  }
  if (!lines.length) return "";
  const head = [
    `Referenced conversation "${title}" (${session.id ?? "unknown"}).`,
    `${lines.length} message${lines.length === 1 ? "" : "s"} shown in order, newest last` +
      (omitted ? `, ${omitted} earlier message${omitted === 1 ? "" : "s"} omitted for length.` : "."),
  ].join(" ");
  return [head, "", ...lines].join("\n");
}

/** Compare Host-owned project paths without turning a filesystem root into no project. */
function canonicalProject(path: string | null | undefined): string {
  if (!path) return "";
  return path.replace(/[\\/]+$/, "") || path;
}

function foreignSessionId(id: string): boolean {
  return id.startsWith("remote:") || id.startsWith("native-pi:");
}

function attachmentTitle(session: ReferencedSession, id: string): string {
  return session.title?.slice(0, TITLE_LIMIT).trim() || id;
}

/** Slice before normalizing or escaping: the focused Host row may contain large text. */
function preview(content: string | undefined, limit: number): string {
  if (!content) return "";
  const prefix = content.slice(0, limit);
  // Avoid leaving a dangling high surrogate if the UTF-16 cap split an emoji.
  const text = prefix.replace(/[\uD800-\uDBFF]$/, "").replace(/\s+/g, " ").trim();
  return text && content.length > limit ? `${text}…` : text;
}

/** Historical strings cannot close the prompt wrapper or create new index entries. */
function quoted(value: string, limit?: number): string {
  let encoded = '"';
  for (const char of value) {
    const part = char === "&" ? "&amp;"
      : char === "<" ? "&lt;"
      : char === ">" ? "&gt;"
      : JSON.stringify(char).slice(1, -1);
    // Leave room for both the closing quote and the omission marker.
    if (limit !== undefined && encoded.length + part.length + 2 > limit) return `${encoded}…"`;
    encoded += part;
  }
  return `${encoded}"`;
}

function mainMessage(message: ReferencedMessage, id: string): boolean {
  return (message.sessionId === undefined || message.sessionId === id) &&
    !message.parentToolCallId && !message.nestedParentToolCallId && !message.agentName;
}

function answerTarget(
  message: ReferencedMessage,
  sessionId: string,
  currentTurnId: string | undefined,
): AnswerTarget | undefined {
  const { id, turnId, status, runDiagnostics } = message;
  if (
    message.role !== "assistant" || !mainMessage(message, sessionId) ||
    message.toolName || message.toolCallId || message.providerReplay?.toolCalls?.length ||
    typeof id !== "string" || id.length > 256 || !id.trim() ||
    typeof turnId !== "string" || turnId.length > 128 || !turnId.trim() || turnId === currentTurnId ||
    (status !== "complete" && status !== "error" && status !== "aborted") ||
    (runDiagnostics && runDiagnostics.turnId !== turnId)
  ) return;
  // Host stamps turnId only after joining this session's message and turn indexes.
  return { sessionId, messageId: id, turnId };
}

function answerPreview(message: ReferencedMessage, response: string, limit: number): string {
  const time = preview(message.createdAt, 40);
  const timestamp = time ? `${quoted(time, 43)} — ` : "";
  return `${timestamp}${message.status}; response preview: ${response ? quoted(response, limit + 3) : "not available"}`;
}

function latestQuestion(
  messages: ReferencedMessage[],
  start: number,
  answerIndex: number,
  target: AnswerTarget,
): string {
  for (let index = answerIndex - 1; index >= start; index -= 1) {
    const message = messages[index];
    if (message.role === "user" && message.turnId === target.turnId && mainMessage(message, target.sessionId)) {
      return preview(message.content, QUESTION_PREVIEW_LIMIT);
    }
  }
  return "";
}

function formatAnswerIndex(
  session: ReferencedSession,
  id: string,
  currentTurnId: string | undefined,
  register: RegisterAnswer,
): string {
  const messages = session.messages ?? [];
  const start = Math.max(0, messages.length - INDEX_WINDOW);
  const lines: string[] = [];
  const seenTurns = new Set<string>();
  for (let index = messages.length - 1; index >= start && lines.length < INDEX_ANSWERS; index -= 1) {
    const message = messages[index];
    const turnId = message.turnId;
    if (!turnId || seenTurns.has(turnId) || !mainMessage(message, id) ||
        (message.role !== "user" && message.role !== "assistant" && message.role !== "tool")) continue;
    seenTurns.add(turnId);
    const target = answerTarget(message, id, currentTurnId);
    // Newer runtimes stamp the terminal assistant row. For older rows without
    // diagnostics, use only the last main item of a turn, never an earlier reply.
    if (!target || (message.runDiagnostics && !Number.isFinite(message.runDiagnostics.endedAt ?? NaN))) continue;
    const response = preview(message.content, INDEX_ANSWER_PREVIEW_LIMIT);
    const question = latestQuestion(messages, start, index, target);
    const link = !/[\p{Cs}\p{Cc}\p{Cf}]/u.test(target.messageId) ? formatAnswerTraceLink(id, target.messageId) : "";
    lines.push(
      `${lines.length + 1}. Handle: ${quoted(register(target))}; ${answerPreview(message, response, INDEX_ANSWER_PREVIEW_LIMIT)}; question preview: ${question ? quoted(question, QUESTION_PREVIEW_LIMIT + 3) : "not available in this window"}.${link && link.length <= 192 ? ` Reference: ${link}` : ""}`,
    );
  }
  const heading = `Referenced conversation ${quoted(attachmentTitle(session, id), TITLE_LIMIT + 3)}: recent main-answer index (newest first; up to ${INDEX_ANSWERS} replies from ${INDEX_WINDOW} recent messages, not full conversation context).`;
  if (!lines.length) return `${heading}\nNo eligible answer was found in this window; no diagnostic evidence was loaded.`;
  return [
    heading,
    INSPECTION_GUIDANCE,
    "Choose the latest answer if requested, or one that clearly matches the symptom. If ambiguous, ask the user to reply with a candidate's reference link. Unlisted answers may exist.",
    ...lines,
  ].join("\n");
}

/** Handles belong to this turn only; callers must not replay them from storage. */
export async function resolveSessionReferences({
  host,
  logger,
  sessionId,
  projectPath,
  content,
  currentTurnId,
  registerAnswer,
}: {
  host: Pick<HostProcess, "call">;
  logger: Pick<Logger, "app">;
  sessionId: string;
  projectPath?: string;
  content: string;
  currentTurnId?: string;
  registerAnswer?: RegisterAnswer;
}): Promise<MessageAttachment[]> {
  const project = canonicalProject(projectPath);
  if (foreignSessionId(sessionId) || project.startsWith("remote-project:")) return [];
  const targets = parseSessionReferenceTargets(content).slice(0, MAX_SESSION_LINKS_PER_MESSAGE);
  const attachments: MessageAttachment[] = [];
  const registered = new Map<string, string>();
  const register = registerAnswer && ((target: AnswerTarget) => {
    const key = JSON.stringify(target);
    const existing = registered.get(key);
    if (existing) return existing;
    const handle = registerAnswer(target);
    if (!handle || handle.length > HANDLE_LIMIT) throw new Error("Invalid referenced-answer handle");
    registered.set(key, handle);
    return handle;
  });
  for (const { sessionId: id, messageId } of targets) {
    const exact = messageId !== undefined;
    const self = id === sessionId;
    if (foreignSessionId(id) || (self && (!exact || !currentTurnId))) continue;
    if (!self && register && !project) continue;
    try {
      const result = await host.call<{ session?: ReferencedSession | null }>("session.get", {
        id,
        messageLimit: exact ? 1 : register ? INDEX_WINDOW : SESSION_REFERENCE_MESSAGE_LIMIT,
        contentLimit: exact ? EXACT_ANSWER_PREVIEW_LIMIT
          : register ? INDEX_ANSWER_PREVIEW_LIMIT : SESSION_REFERENCE_CONTENT_LIMIT,
        ...(exact ? { messageAround: messageId } : {}),
      });
      const referenced = result.session;
      if (!referenced || referenced.id !== id) {
        logger.app("session", "warn", "session reference not found", { sessionId, data: id });
        continue;
      }
      if (canonicalProject(referenced.projectPath) !== project || referenced.remoteWorkspace ||
          (referenced.source !== undefined && referenced.source !== "desktop")) {
        logger.app("session", "warn", "session reference outside this local project was skipped", {
          sessionId,
          data: id,
        });
        continue;
      }
      let text: string;
      if (exact) {
        // A focus read with a one-row window must produce exactly that row. Never
        // use a neighbor, tail, or navigation parent as a fallback.
        const message = referenced.messages?.[0];
        if (referenced.navigationParent || referenced.messages?.length !== 1 || !message || message.id !== messageId) continue;
        const target = answerTarget(message, id, currentTurnId);
        if (!target) continue;
        const response = preview(message.content, EXACT_ANSWER_PREVIEW_LIMIT);
        text = `Exact referenced assistant answer (preview only, not full conversation context).\n${answerPreview(message, response, EXACT_ANSWER_PREVIEW_LIMIT)}.`;
        if (register) text += `\n${INSPECTION_GUIDANCE}\nHandle: ${quoted(register(target))}.`;
      } else {
        text = register
          ? formatAnswerIndex(referenced, id, currentTurnId, register)
          : formatSessionExcerpt(referenced);
      }
      if (text) attachments.push({ kind: "session", name: attachmentTitle(referenced, id), ref: id, text });
    } catch (error) {
      logger.app("session", "warn", "session reference read failed", {
        sessionId,
        data: `${id}: ${String(error)}`,
      });
    }
  }
  return attachments;
}
