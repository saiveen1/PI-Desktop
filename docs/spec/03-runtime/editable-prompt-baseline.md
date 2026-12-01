# Editable Desktop prompt baseline

Settings > Instructions edits product-owned prompt templates for the ordinary
local Desktop runtime. The shared catalog is also consumed by runtime assembly;
it is not a second list maintained by the renderer. Conditions describe when a
template applies, not which sections ran in a past turn. Parameter markers
are interpolated once by the owning section, never executed as code.

`AppSettings.promptBaseline` is an optional versioned value in the existing
Host settings envelope. Version 1 contains `overrides: Record<string,string>`
and optional `replacement: string`. Missing settings and missing keys use the
shipped defaults. Empty text is intentional. Whole replacement, even empty,
supersedes the built-in baseline; returning to section mode preserves saved
individual overrides. A selected persona, user instruction files, external
mode definitions and tool schemas are not equivalent to baseline prose.
The same replacement applies to main and child baseline prose; an inherited
persona and a delegate's specialist role remain explicit independent inputs.
For configured baselines on adapters that fold system deltas, Desktop restores
its own section order after replay without moving third-party section slots or
rewriting durable history. Chronological adapters retain their normal updates.
Changing text never changes a tool grant, approval, workspace or sandbox.
No database table or transcript rewrite is needed. Unknown well-formed IDs
round-trip inertly; unknown versions, malformed fields or excessive sizes
are rejected. Limits: 128 override keys, 64 ASCII characters per ID, 64 KiB
UTF-8 per value and 256 KiB combined. Settings writes are atomic.

## Actual request

Run details inspect one turn and one physical request attempt from locally
retained call traces, not an approximation based on today's configuration.
Keep provider role/field ordering, distinguish separately declared tools,
and distinguish a captured HTTP body from an adapter-only observation.
Source attribution must be tied to the observed text, not guessed from a
heading. Absence of capture, unsupported protocols, eviction, truncation and
redaction limit what can be verified. Provider-private instructions cannot be
shown. This view grants no new remote, plugin or model read access.
