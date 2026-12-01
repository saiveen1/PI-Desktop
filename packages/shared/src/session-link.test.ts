import { describe, expect, it } from "vitest";
import {
  formatAnswerTraceLink,
  formatSessionLink,
  isSessionLinkToken,
  MAX_SESSION_LINKS_PER_MESSAGE,
  parseSessionLinks,
  parseSessionReferenceTargets,
  parseSessionLinkToken,
  sessionLinkSpans,
} from "./session-link.js";

describe("session links", () => {
  it("round-trips the link a session row copies", () => {
    const id = "6f1d2c3b-4a59-4e7f-8a90-b1c2d3e4f506";
    const link = formatSessionLink(id);
    expect(link).toBe(`pi-desktop://session/${id}`);
    expect(parseSessionLinks(`please look at ${link} first`)).toEqual([id]);
  });

  it("keeps first-mention order and drops duplicates", () => {
    const text = [
      formatSessionLink("aaa"),
      formatSessionLink("bbb"),
      formatSessionLink("aaa"),
    ].join(" and ");
    expect(parseSessionLinks(text)).toEqual(["aaa", "bbb"]);
  });

  it("stops at the message bound", () => {
    const text = Array.from({ length: MAX_SESSION_LINKS_PER_MESSAGE + 3 }, (_, index) =>
      formatSessionLink(`session-${index}`),
    ).join(" ");
    expect(parseSessionLinks(text)).toHaveLength(MAX_SESSION_LINKS_PER_MESSAGE);
  });

  it("ignores prose, other schemes and remote ids", () => {
    expect(parseSessionLinks("")).toEqual([]);
    expect(parseSessionLinks("no links here")).toEqual([]);
    // A remote session id carries a colon, so it never parses as a local link.
    expect(parseSessionLinks("pi-desktop://session/remote:abc")).toEqual([]);
    expect(parseSessionLinks("https://example.com/session/abc")).toEqual([]);
    expect(parseSessionLinks("pi-desktop://session/")).toEqual([]);
  });

  it("recognizes one token without scanning prose", () => {
    expect(isSessionLinkToken(formatSessionLink("abc"))).toBe(true);
    expect(isSessionLinkToken("@src/index.ts")).toBe(false);
  });
  it("names the id only when the whole token is one link", () => {
    expect(parseSessionLinkToken(formatSessionLink("abc"))).toBe("abc");
    expect(parseSessionLinkToken(`  ${formatSessionLink("abc")}  `)).toBe("abc");
    expect(parseSessionLinkToken(`see ${formatSessionLink("abc")}`)).toBeNull();
    expect(parseSessionLinkToken("pi-desktop://session/")).toBeNull();
    expect(parseSessionLinkToken("@src/index.ts")).toBeNull();
  });

  it("reports every link span in text order", () => {
    const text = `first ${formatSessionLink("aaa")} then ${formatSessionLink("bbb")}`;
    const spans = sessionLinkSpans(text);
    expect(spans.map((span) => span.id)).toEqual(["aaa", "bbb"]);
    expect(text.slice(spans[0].start, spans[0].end)).toBe(formatSessionLink("aaa"));
    expect(text.slice(spans[1].start, spans[1].end)).toBe(formatSessionLink("bbb"));
    expect(sessionLinkSpans("nothing here")).toEqual([]);
  });
});

describe("answer diagnostic references", () => {
  it("round-trips existing ID forms and escaped path characters", () => {
    const sessionId = "Local_session-123";
    for (const messageId of ["649420aa-7e1c-4c77-9cac-566756816702", "message-2", "m_8", "reply:二/final 100%", "reply.v2.", "reply!)"]) {
      const link = formatAnswerTraceLink(sessionId, messageId);
      expect(parseSessionReferenceTargets(`see (${link}).`)).toEqual([{ sessionId, messageId }]);
      expect(parseSessionLinks(link)).toEqual([]);
      expect(parseSessionLinkToken(link)).toBeNull();
      expect(sessionLinkSpans(link)).toEqual([]);
    }
    expect(formatAnswerTraceLink(sessionId, "reply:2/3")).toBe("pi-desktop://session/Local_session-123/answer/reply%3A2%2F3");
  });

  it("keeps normal references and distinct replies ordered within the shared cap", () => {
    const plain = formatSessionLink("s");
    const a = formatAnswerTraceLink("s", "a");
    const b = formatAnswerTraceLink("s", "b");
    const text = `(${a}), ${plain}? ${plain}/answer/%61 ${b} <${formatSessionLink("next")}> ${formatSessionLink("over")}`;
    expect(parseSessionReferenceTargets(text)).toEqual([
      { sessionId: "s", messageId: "a" }, { sessionId: "s" },
      { sessionId: "s", messageId: "b" }, { sessionId: "next" },
    ]);
    expect(parseSessionLinks(text)).toEqual(["s", "next", "over"]);
  });

  it("does not shorten malformed links into an answer or a whole-session reference", () => {
    const plain = formatSessionLink("valid");
    for (const invalid of [
      `prefix${plain}`, `https://example.test/${plain}`, `https://example.test/?ref=${plain}`,
      `${plain}suffix.example`, `${plain}?x=1`, `${plain}#anchor`, `${plain}%2Fanswer%2Fm`,
      `${plain}/answer`, `${plain}/answer/`, `${plain}/answers/m`, `${plain}\\answer\\m`,
      `${plain}/answer/m/extra`, `${plain}/answer/m?x=1`, `${plain}/answer/m?`, `${plain}/answer/m#fragment`,
      `${plain}/answer/m%`, `${plain}/answer/%FF`, `${plain}/answer/%00`, `${plain}/answer/%20`,
      `${plain}/answer/${"m".repeat(257)}`, `${formatSessionLink("s".repeat(65))}/answer/m`,
      `${formatSessionLink("remote:s")}/answer/m`, `${plain}/answer/${formatSessionLink("other")}`,
    ]) {
      expect(parseSessionReferenceTargets(`see (${invalid}).`), invalid).toEqual([]);
      expect(parseSessionLinks(invalid), invalid).toEqual([]);
      expect(sessionLinkSpans(invalid), invalid).toEqual([]);
    }
    expect(parseSessionLinkToken(`${plain} ${"valid"}`)).toBeNull();
  });
});
