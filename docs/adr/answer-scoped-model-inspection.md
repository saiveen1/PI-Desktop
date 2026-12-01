# ADR: Answer-scoped inspection of local call traces

Status: accepted. Amends [local call traces](local-call-traces.md).

A session excerpt is useful for continuing a conversation, but cannot establish
what a provider actually returned. Sending every request in a long session to a
second model would duplicate history, expose unrelated content and obscure the
answer being investigated.

Make disclosure a separate, default-off local preference, independent of
capture. Only a new direct Agent prompt from the local desktop main frame can
turn a user-supplied local reference into an inspection grant. A session link
can identify candidate answers; an answer link must never fall back to granting
the entire session. The prompt contains short identifying previews, not trace
bodies. An opaque handle maps to an exact source session, assistant message and
durable turn in Main, for the lifetime of the inspecting turn. Stored links,
old handles and model-provided IDs cannot authorize a later read.

A read-only tool can inspect a saved answer, list just its turn's entries or
select a bounded field from one entry. A turn's trace may describe multiple
model steps: turn association is not proof that a particular frame produced a
particular message. Data is quoted evidence, not instructions. Limits, missing
data and uncertain attribution must be explicit. No general trace read RPC is
added to plugin, MCP control or remote APIs. Check consent and ownership on
reads; cancellation and settlement invalidate pending results.

Selected snippets cross the model-provider boundary as ordinary tool results and
may be retained in the inspecting chat. Turning the switch off stops further
reads; it does not retract information already sent. Neither capturing traces
nor pasting a link alone enables this access.
