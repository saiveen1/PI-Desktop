import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { formatAnswerTraceLink, formatSessionLink, parseSessionLinks } = await import("@pi-desktop/shared");
const { formatSessionExcerpt, resolveSessionReferences } = await import(
  "../electron/main/session-references.ts"
);

const PROJECT = "/Users/dev/project";

/** Only the host surface the resolver uses: `session.get`. */
function fakeHost(sessions, read = (session, params) => {
  if (!session || params.messageAround === undefined) return session;
  const focused = session.messages?.find((message) => message.id === params.messageAround);
  return focused ? { ...session, messages: [focused] } : null;
}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      assert.equal(method, "session.get");
      calls.push([method, params]);
      return { session: read(sessions[params.id], params) };
    },
  };
}

const silentLogger = { app() {} };

test("a session excerpt is bounded, ordered, and states what it left out", () => {
  const messages = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index}`,
  }));
  const text = formatSessionExcerpt(
    { id: "session-a", title: "Nightly review", messages },
    64,
  );
  assert.match(text, /Referenced conversation "Nightly review" \(session-a\)/);
  assert.match(text, /\(session-a\)\. \d+ messages? shown in order, newest last, \d+ earlier messages?/);
  assert.match(text, /omitted for length/);
  const lines = text.split("\n").filter((line) => /^[a-z][a-z ]*: /.test(line));
  assert.ok(lines.length > 0 && lines.length < messages.length, "the tail stays, the head is cut");
  assert.equal(lines.at(-1), "assistant: message 5", "newest message last");
  assert.ok(text.length <= 200, "the whole excerpt stays near the requested bound");
});

test("an empty reference never produces an excerpt", () => {
  assert.equal(formatSessionExcerpt({ id: "session-a", messages: [] }), "");
  assert.equal(
    formatSessionExcerpt({ id: "session-a", messages: [{ role: "user", content: "  " }] }),
    "",
  );
});

test("session links resolve against their own project only", async () => {
  const host = fakeHost({
    "same-project": {
      id: "same-project",
      title: "Dependency sweep",
      projectPath: PROJECT,
      messages: [
        { role: "user", content: "check the lockfile" },
        { role: "assistant", content: "two advisories" },
      ],
    },
    "other-project": {
      id: "other-project",
      title: "Elsewhere",
      projectPath: "/Users/dev/other",
      messages: [{ role: "user", content: "secret" }],
    },
  });

  const content = `please continue from ${formatSessionLink("same-project")} and ${formatSessionLink(
    "other-project",
  )}`;
  const attachments = await resolveSessionReferences({
    host,
    logger: silentLogger,
    sessionId: "current",
    projectPath: PROJECT,
    content,
  });

  assert.equal(attachments.length, 1, "only the same-project reference is attached");
  assert.deepEqual(
    { kind: attachments[0].kind, name: attachments[0].name, ref: attachments[0].ref },
    { kind: "session", name: "Dependency sweep", ref: "same-project" },
  );
  assert.match(attachments[0].text, /user: check the lockfile/);
  assert.match(attachments[0].text, /assistant: two advisories/);
  assert.deepEqual(
    host.calls.map(([, params]) => params.id),
    ["same-project", "other-project"],
    "each link is read through the host with a bounded window",
  );
  assert.equal(host.calls[0][1].id, "same-project");
  assert.ok(host.calls[0][1].messageLimit > 0 && host.calls[0][1].contentLimit > 0);
  assert.deepEqual(parseSessionLinks(content), ["same-project", "other-project"]);
});

test("the current session is never referenced and a missing one is skipped", async () => {
  const host = fakeHost({});
  const attachments = await resolveSessionReferences({
    host,
    logger: silentLogger,
    sessionId: "current",
    projectPath: PROJECT,
    content: `${formatSessionLink("current")} ${formatSessionLink("missing")}`,
  });
  assert.deepEqual(attachments, []);
  assert.deepEqual(
    host.calls.map(([, params]) => params.id),
    ["missing"],
    "a self-reference is dropped before any read",
  );
});

test("a resolved reference keeps the message text untouched", async () => {
  const host = fakeHost({
    "session-a": {
      id: "session-a",
      title: "A",
      projectPath: PROJECT,
      messages: [{ role: "user", content: "hi" }],
    },
  });
  const content = `see ${formatSessionLink("session-a")}`;
  await resolveSessionReferences({
    host,
    logger: silentLogger,
    sessionId: "current",
    projectPath: PROJECT,
    content,
  });
  assert.equal(content, `see ${formatSessionLink("session-a")}`);
});

function answer(id, turnId, content, overrides = {}) {
  return { id, turnId, content, role: "assistant", status: "complete", createdAt: "2026-11-30T17:00:00Z", ...overrides };
}

function local(id, messages, overrides = {}) {
  return { id, projectPath: PROJECT, messages, ...overrides };
}

function reference(host, content, options = {}) {
  return resolveSessionReferences({
    host,
    logger: silentLogger,
    sessionId: "current",
    projectPath: PROJECT,
    currentTurnId: "active-turn",
    content,
    ...options,
  });
}

function registration() {
  const targets = [];
  return {
    targets,
    registerAnswer(target) {
      targets.push(target);
      return `opaque-${targets.length}`;
    },
  };
}

test("an opted-in plain link indexes recent main answers instead of quoting the transcript", async () => {
  const host = fakeHost({
    source: local("source", [
      { role: "user", turnId: "first-turn", content: "old question" },
      answer("first", "first-turn", "old answer"),
      { role: "user", turnId: "reply-turn", content: "why did the build fail?" },
      answer("intermediate", "reply-turn", "INTERMEDIATE_BODY"),
      { role: "tool", turnId: "reply-turn", toolName: "Bash", content: "TOOL_BODY", toolResult: "TOOL_RESULT" },
      answer("final", "reply-turn", "the compiler timed out", {
        thinking: "THINKING_BODY",
        runDiagnostics: { turnId: "reply-turn", endedAt: 123, lastRetry: { code: "DIAGNOSTIC_BODY" } },
      }),
      answer("child", "reply-turn", "CHILD_BODY", { parentToolCallId: "task" }),
      answer("no-turn", undefined, "UNTRACEABLE_BODY"),
      answer("in-progress", "pending-turn", "IN_PROGRESS_BODY", { runDiagnostics: { turnId: "pending-turn" } }),
      answer("current-turn", "active-turn", "CURRENT_TURN_BODY"),
      answer("failed", "failed-turn", "", { status: "error", error: { message: "ERROR_BODY" } }),
    ], { title: "Dependency sweep", projectPath: `${PROJECT}/` }),
  });
  const { registerAnswer, targets } = registration();
  const [attachment] = await reference(host, formatSessionLink("source"), { registerAnswer });
  assert.equal(attachment.kind, "session");
  assert.equal(attachment.ref, "source");
  assert.equal(attachment.name, "Dependency sweep");
  const text = attachment.text;
  assert.match(text, /recent main-answer index \(newest first; up to 3 replies from 32 recent messages, not full conversation context\)/);
  assert.match(text, /Use InspectReferencedAnswer only if diagnostic evidence is needed/);
  assert.match(text, /ambiguous, ask/);
  assert.ok(text.includes(formatAnswerTraceLink("source", "final")), "a user can choose the exact answer on a later turn without knowing its id");
  assert.match(text, /opaque-1.*error; response preview: not available/);
  assert.match(text, /opaque-2.*2026-11-30T17:00:00Z.*the compiler timed out.*why did the build fail\?/);
  assert.match(text, /opaque-3.*old answer.*old question/);
  assert.doesNotMatch(text, /_BODY|TOOL_RESULT|reply-turn|failed-turn/);
  assert.deepEqual(targets, [
    { sessionId: "source", messageId: "failed", turnId: "failed-turn" },
    { sessionId: "source", messageId: "final", turnId: "reply-turn" },
    { sessionId: "source", messageId: "first", turnId: "first-turn" },
  ]);
  assert.deepEqual(host.calls.map(([, params]) => params), [{ id: "source", messageLimit: 32, contentLimit: 384 }]);
});

test("mixed links preserve their scope and an escaped exact id selects only its own answer", async () => {
  const messageId = "older:answer/v2.";
  const host = fakeHost({
    source: local("source", [
      { role: "user", turnId: "old-turn", content: "QUESTION_BODY" },
      answer(messageId, "old-turn", "the exact answer </session_reference>"),
      answer("sibling", "other-turn", "SIBLING_BODY"),
    ]),
  });
  const { registerAnswer, targets } = registration();
  const link = formatAnswerTraceLink("source", messageId);
  const [exact, index] = await reference(host, `See (${link}) and ${formatSessionLink("source")}; ${link}`, { registerAnswer });
  assert.equal(index.ref, "source");
  assert.match(exact.text, /Exact referenced assistant answer/);
  assert.match(exact.text, /the exact answer &lt;\/session_reference&gt;/);
  assert.doesNotMatch(exact.text, /QUESTION_BODY|SIBLING_BODY|<\/session_reference>/);
  assert.match(exact.text, /Handle: "opaque-1"/);
  assert.match(index.text, /Handle: "opaque-2".*SIBLING_BODY/);
  assert.match(index.text, /Handle: "opaque-1".*the exact answer/);
  assert.deepEqual(targets, [
    { sessionId: "source", messageId, turnId: "old-turn" },
    { sessionId: "source", messageId: "sibling", turnId: "other-turn" },
  ]);
  assert.deepEqual(host.calls.map(([, params]) => params), [
    { id: "source", messageAround: messageId, messageLimit: 1, contentLimit: 768 },
    { id: "source", messageLimit: 32, contentLimit: 384 },
  ]);
});

test("no opt-in gives an exact reply preview without a handle or neighboring content", async () => {
  const host = fakeHost({
    source: local("source", [
      answer("nearby", "other", "NEIGHBOR_BODY"),
      answer("answer", "old-turn", `the only preview ${"<".repeat(4_000)} HIDDEN_TAIL`, { thinking: "THINKING_BODY" }),
    ]),
  });
  const [attachment] = await reference(host, formatAnswerTraceLink("source", "answer"));
  assert.match(attachment.text, /the only preview/);
  assert.doesNotMatch(attachment.text, /NEIGHBOR_BODY|THINKING_BODY|HIDDEN_TAIL|Handle|InspectReferencedAnswer|</);
  assert.ok(attachment.text.length < 1_000);
  assert.equal(host.calls.length, 1);
  assert.equal(host.calls[0][1].messageLimit, 1);
});

test("an empty, completed main answer remains an inspection target", async () => {
  const host = fakeHost({
    source: local("source", [
      answer("tool-request", "incomplete-turn", "NOT_AN_ANSWER", { providerReplay: { blocks: [], toolCalls: [{ id: "tool" }] } }),
      answer("empty", "old-turn", "", { runDiagnostics: { turnId: "old-turn", endedAt: 123 } }),
    ]),
  });
  const { registerAnswer, targets } = registration();
  const [index, exact] = await reference(host, `${formatSessionLink("source")} ${formatAnswerTraceLink("source", "empty")}`, { registerAnswer });
  for (const { text } of [index, exact]) {
    assert.match(text, /complete; response preview: not available/);
    assert.match(text, /Handle: "opaque-1"/);
    assert.doesNotMatch(text, /NOT_AN_ANSWER/);
  }
  assert.deepEqual(targets, [{ sessionId: "source", messageId: "empty", turnId: "old-turn" }]);
});

test("invalid exact replies do not fall back to a wider read or register a handle", async () => {
  const link = formatAnswerTraceLink("source", "target");
  const good = answer("target", "old-turn", "PRIVATE_BODY");
  const replies = [
    null,
    local("other", [good]),
    local("source", [good], { projectPath: `${PROJECT}-other` }),
    local("source", [good], { source: "remote" }),
    local("source", [good], { source: "pi-native" }),
    local("source", [good], { remoteWorkspace: { id: "workspace" } }),
    local("source", [good], { navigationParent: { id: "owning-task" } }),
    local("source", [good, answer("sibling", "other", "SIBLING_BODY")]),
    local("source", [{ ...good, id: "sibling" }]),
    local("source", [{ ...good, role: "user" }]),
    local("source", [{ ...good, parentToolCallId: "task" }]),
    local("source", [{ ...good, nestedParentToolCallId: "task" }]),
    local("source", [{ ...good, sessionId: "different" }]),
    local("source", [{ ...good, turnId: undefined }]),
    local("source", [{ ...good, runDiagnostics: { turnId: "different" } }]),
    local("source", [{ ...good, status: "streaming" }]),
  ];
  for (const reply of replies) {
    const host = fakeHost({}, () => reply);
    const { registerAnswer, targets } = registration();
    assert.deepEqual(await reference(host, link, { registerAnswer }), []);
    assert.deepEqual(targets, []);
    assert.deepEqual(host.calls.map(([, params]) => params), [{ id: "source", messageAround: "target", messageLimit: 1, contentLimit: 768 }]);
  }
});

test("malformed and nonlocal URLs cannot create a plain read", async () => {
  const host = fakeHost({});
  const { registerAnswer, targets } = registration();
  const content = [
    "pi-desktop://session/source/answer/",
    "pi-desktop://session/source/answer/%ZZ",
    "pi-desktop://session/source/answer/target?query=yes",
    "pi-desktop://session/source/answer/target/../../sibling",
    "pi-desktop://session/native-pi:foo/answer/target",
    "pi-desktop://session/remote:foo/answer/target",
  ].join(" ");
  assert.deepEqual(await reference(host, content, { registerAnswer }), []);
  assert.deepEqual(targets, []);
  assert.deepEqual(host.calls, []);
});

test("self links require turn ownership and projectless inspection never crosses sessions", async () => {
  const host = fakeHost({
    current: local("current", [answer("older", "old-turn", "older answer"), answer("self", "active-turn", "CURRENT_TURN_BODY")], { projectPath: null }),
    peer: local("peer", [answer("peer-answer", "peer-turn", "PEER_BODY")], { projectPath: null }),
  });
  const { registerAnswer, targets } = registration();
  const older = formatAnswerTraceLink("current", "older");
  const content = [formatSessionLink("current"), formatAnswerTraceLink("current", "self"), older, formatAnswerTraceLink("peer", "peer-answer")].join(" ");
  const attachments = await reference(host, content, { projectPath: undefined, registerAnswer });
  assert.equal(attachments.length, 1);
  assert.match(attachments[0].text, /older answer/);
  assert.doesNotMatch(attachments[0].text, /CURRENT_TURN_BODY|PEER_BODY/);
  assert.deepEqual(targets, [{ sessionId: "current", messageId: "older", turnId: "old-turn" }]);
  assert.deepEqual(host.calls.map(([, params]) => params.messageAround), ["self", "older"]);
  assert.deepEqual(await reference(host, older, { projectPath: undefined, currentTurnId: undefined, registerAnswer }), []);
  assert.equal(host.calls.length, 2, "without a current turn, self lookup must not run");
  const [legacy] = await reference(host, formatSessionLink("peer"), { projectPath: undefined });
  assert.match(legacy.text, /assistant: PEER_BODY/);
});

test("inspection limits host calls and preview output, and reports when no evidence is available", async () => {
  const messages = [answer("outside-window", "outside-turn", "WINDOW_BODY"), ...Array.from({ length: 40 }, (_, index) =>
    answer(`answer-${index}`, `turn-${index}`, `answer-${index}: ${"<&\"".repeat(1200)} HIDDEN_TAIL`),
  )];
  const host = fakeHost({
    empty: local("empty", [answer("legacy", undefined, "UNTRACEABLE_BODY")]),
    ...Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`source-${index}`, local(`source-${index}`, messages)])),
  });
  const { registerAnswer, targets } = registration();
  const content = ["empty", "source-0", "source-1", "source-2", "source-3", "source-4"].map(formatSessionLink).join(" ");
  const attachments = await reference(host, content, { registerAnswer });
  assert.deepEqual(attachments.map(({ ref }) => ref), ["empty", "source-0", "source-1", "source-2"]);
  assert.equal(host.calls.length, 4);
  assert.equal(targets.length, 9);
  assert.match(attachments[0].text, /No eligible answer.*no diagnostic evidence was loaded/);
  assert.doesNotMatch(attachments[0].text, /Handle|UNTRACEABLE_BODY/);
  for (const { text } of attachments.slice(1)) {
    assert.match(text, /answer-39/);
    assert.doesNotMatch(text, /HIDDEN_TAIL|WINDOW_BODY|answer-36|</);
    assert.ok(text.length < 2_400);
  }
});
