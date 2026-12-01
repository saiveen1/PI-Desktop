/** Plain-text conversation references recognized by the Composer and Electron main. */
export const SESSION_LINK_SCHEME = "pi-desktop";
export const SESSION_LINK_HOST = "session";
export const MAX_SESSION_LINKS_PER_MESSAGE = 4;
const LINK_PREFIX = `${SESSION_LINK_SCHEME}://${SESSION_LINK_HOST}/`;
const MAX_MESSAGE_ID_LENGTH = 256;
const MAX_LINK_LENGTH = LINK_PREFIX.length + 64 + "/answer/".length + MAX_MESSAGE_ID_LENGTH * 9;

export type SessionReferenceTarget = { sessionId: string; messageId?: string };

// Capture the whole URL candidate before validating it. In particular, a path,
// query, fragment or percent escape must never fall back to a shorter link.
const LINK_CANDIDATE = /(?<![^\s([{<"'`“‘（【「『。！，、；：？）】」』])pi-desktop:\/\/session\/[^\s<>"'`“”‘’（【「『。！，、；：？）】」』]+/gu;
const LINK_TOKEN = /^pi-desktop:\/\/session\/([A-Za-z0-9_-]{1,64})(?:\/answer\/((?:[A-Za-z0-9._~-]|%[\dA-Fa-f]{2})+))?$/;
const TRAILING_PROSE = /[.)\]},!;]/;

/** The link a session row copies and a Composer draft accepts. */
export function formatSessionLink(sessionId: string): string {
  return `${LINK_PREFIX}${sessionId}`;
}

/** A reference to one durable answer, not to the rest of its conversation. */
export function formatAnswerTraceLink(sessionId: string, messageId: string): string {
  // Escape punctuation that would otherwise be confused with prose delimiters.
  const encoded = encodeURIComponent(messageId)
    .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\.+$/, dots => "%2E".repeat(dots.length));
  return `${formatSessionLink(sessionId)}/answer/${encoded}`;
}

function parseReferenceToken(token: string): SessionReferenceTarget | null {
  if (token.length > MAX_LINK_LENGTH) return null;
  const match = LINK_TOKEN.exec(token);
  if (!match) return null;
  const [, sessionId, encoded] = match;
  if (encoded === undefined) return { sessionId };
  try {
    const messageId = decodeURIComponent(encoded);
    if (!messageId.trim() || messageId.length > MAX_MESSAGE_ID_LENGTH || messageId === "." || messageId === ".." || /[\p{Cc}\p{Cf}]/u.test(messageId)) return null;
    return { sessionId, messageId };
  } catch {
    return null; // Invalid percent-encoded UTF-8.
  }
}

/** An exact, optionally whitespace-padded link without sentence punctuation. */
export function parseSessionReferenceTargetToken(text: string): SessionReferenceTarget | null {
  return parseReferenceToken(text.trim());
}

function* referenceSpans(text: string): Generator<{ target: SessionReferenceTarget; start: number; end: number }> {
  if (!text?.includes(LINK_PREFIX)) return;
  for (const match of text.matchAll(LINK_CANDIDATE)) {
    const start = match.index;
    if (start === undefined) continue;
    const raw = match[0];
    let end = raw.length;
    while (end > LINK_PREFIX.length && TRAILING_PROSE.test(raw[end - 1])) end--;
    // Preserve an ordinary conversation link at the end of a prose question;
    // a scoped link with a literal query marker is not a diagnostic grant.
    if (raw[end - 1] === "?" && raw.indexOf("/", LINK_PREFIX.length) === -1) end--;
    const token = raw.slice(0, end);
    const target = parseReferenceToken(token);
    if (target) yield { target, start, end: start + token.length };
  }
}

/** Distinct plain and answer-scoped targets in first-mention order. */
export function parseSessionReferenceTargets(text: string): SessionReferenceTarget[] {
  const found: SessionReferenceTarget[] = [];
  for (const { target } of referenceSpans(text)) {
    if (found.some(prior => prior.sessionId === target.sessionId && prior.messageId === target.messageId)) continue;
    found.push(target);
    if (found.length >= MAX_SESSION_LINKS_PER_MESSAGE) break;
  }
  return found;
}

/** Legacy transcript references: never treat a scoped answer as a whole conversation. */
export function parseSessionLinks(text: string): string[] {
  const found: string[] = [];
  for (const { target } of referenceSpans(text)) {
    if (target.messageId !== undefined || found.includes(target.sessionId)) continue;
    found.push(target.sessionId);
    if (found.length >= MAX_SESSION_LINKS_PER_MESSAGE) break;
  }
  return found;
}

/** Whether the text carries an ordinary session link. */
export function isSessionLinkToken(token: string): boolean {
  return parseSessionLinks(token).length > 0;
}

/** The session id when the whole token is an ordinary session link. */
export function parseSessionLinkToken(text: string): string | null {
  const target = parseReferenceToken(text.trim());
  return target && target.messageId === undefined ? target.sessionId : null;
}

/** Spans of ordinary session links only. Scoped URLs must stay literal in a draft. */
export function sessionLinkSpans(text: string): Array<{ id: string; start: number; end: number }> {
  const spans: Array<{ id: string; start: number; end: number }> = [];
  for (const { target, start, end } of referenceSpans(text)) {
    if (target.messageId === undefined) spans.push({ id: target.sessionId, start, end });
  }
  return spans;
}
