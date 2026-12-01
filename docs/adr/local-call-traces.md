# ADR: Bounded local call traces, separate from chat history

Status: accepted

A rendered answer is insufficient evidence of the request that produced it:
retries can change payload fields, tool output can be shortened before replay,
and a provider's final event can disagree with earlier deltas. Rebuilding an
old request from today's configuration would conceal these differences.

Capture during local agent execution. The runtime observes the provider and
tool boundaries; Host owns local retention and read authorization. Keep the
existing prompt-free run summary unchanged. Do not automatically append collected
bodies to messages or context, or expose them in ordinary logs, plugin APIs or
remote-control responses. [Answer-scoped inspection](answer-scoped-model-inspection.md)
is the explicit opt-in exception for bounded tool-result excerpts. An
unavailable or partial observation must not be shown as a complete wire capture.
Only load the directory on opening a turn's details; read bodies separately.
An instruction-only view projects retained request fields and separates tool
declarations. Optional source matches describe exact occurrences in the scrubbed
payload, not an inferred author. Never store a second copy of source text,
exceed the capture limit for attribution, or silently fill missing history.

Capture defaults on; retention limits and the master switch are device settings.
Event-level capture is separately armed for one turn. No diagnostic is worth
failing the model request or changing its content. Bounded or evicted data can
limit troubleshooting, and arbitrary user text may still be sensitive. This is
not an audit log or a secure archive. See the [storage contract](../spec/03-runtime/04-data-storage.md).
