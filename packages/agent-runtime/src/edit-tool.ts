import { Type } from "typebox";

import { isRecord } from "./agent-messages.js";

const MAX_REPLACEMENTS = 200;

export const preferredEditGuidance =
  "Prefer Edit with `path` and `edits: [{old, new}]` for localized text replacements. Use source text already displayed, including shell output; Read only if the needed text is unknown or the host asks for it. Choose one form; never mix `edits`, line-anchored `ops`, or the legacy pair.";

export const editDescription = [
  "Edit an existing file. Prefer `path` and `edits: [{old, new}]` for exact text replacements.",
  `Send 1–${MAX_REPLACEMENTS} replacements. Each nonempty old must be distinct and match exactly once in the same initial snapshot, without overlapping another match. Copy the source text without Read line numbers or headers. Use an empty new string for deletion.`,
  "A nonblank tag is optional with edits but must be the current 4-hex tag from Read, Grep, Write, or Edit; stale tags are not recovered in this form.",
  "For the line-anchored form, supply path, tag, and ops with new content only. Ops: PUT N.=M: replace inclusive lines N–M; PUT <N: insert before N; PUT >N: insert after N; PUT >$: append; CUT N.=M delete; REM delete the file; MV DEST rename after other ops.",
  "Body rows are + plus the final line text. Every PUT with body rows must include the trailing colon, for example PUT 48.=48:. A colonless PUT is only for a register paste such as PUT <1 @name. No -old or context rows. All line numbers refer to the tagged snapshot, not intermediate edits. Equivalent gap locators (e.g. >99 and <100), including repeated appends, require a single PUT with body rows in the intended order.",
  "For the legacy form, supply old_string and new_string with or without tag; new_string may be empty for deletion. Choose exactly one form: do not combine edits with nonblank ops or populated legacy fields, or nonblank ops with populated legacy fields. Omit fields for unused forms.",
  "Re-ground on the tag returned by every successful write. After a failed Edit, classify the error: Read for stale tags or incomplete unseen-line reveals; review a complete EDIT_LINES_UNSEEN reveal before retrying unchanged. Correct syntax or range conflicts directly; do not guess. HOST_OVERLOADED is admission pressure, not a bad patch. Do not edit the same path concurrently.",
].join(" ");

export const editParameters = {
  edits: Type.Optional(Type.Array(Type.Object({
    old: Type.String({ minLength: 1, description: "Exact, nonempty source text that matches once in the initial snapshot." }),
    new: Type.String({ description: "Replacement text; use an empty string to delete the match." }),
  }, { additionalProperties: false }), {
    minItems: 1,
    maxItems: MAX_REPLACEMENTS,
    description: `Preferred: 1–${MAX_REPLACEMENTS} non-overlapping replacements against the same initial snapshot, each with a distinct old. Omit ops, old_string, and new_string when using edits.`,
  })),
  tag: Type.Optional(Type.String({
    description: "4 uppercase hex from the latest Read, Grep, Write, or Edit for this path. Required for ops; optional for edits or the legacy pair. With edits, a supplied nonblank tag must match the current snapshot exactly (no stale-tag recovery).",
  })),
  ops: Type.Optional(Type.String({
    description: "Line-anchored form only; requires tag. One or more newline-separated operation headers with + body rows. A PUT with body rows must end its header with `:` (for example, `PUT 48.=48:`); `PUT 48.=48` followed by + rows is invalid. A colonless PUT is only for a register paste such as `PUT <1 @name`.",
  })),
  old_string: Type.Optional(Type.String({
    description: "Legacy form only: exact nonempty source text that must match once. Supply new_string; omit edits and ops.",
  })),
  new_string: Type.Optional(Type.String({
    description: "Legacy form only: replacement for old_string, or an empty string for deletion.",
  })),
};

export function prepareEditArguments(args: unknown): unknown {
  // Leave optional nulls to Pi's existing provider argument normalization.
  if (!isRecord(args) || args.edits == null) return args;
  const edits = args.edits;
  // Pi's validator can wrap scalars into arrays and coerce values to strings.
  // Do not turn a non-string into a different file mutation.
  if (!Array.isArray(edits) || (edits.length <= MAX_REPLACEMENTS && edits.some((edit) =>
    !isRecord(edit) || typeof edit.old !== "string" || typeof edit.new !== "string"))) {
    throw new Error("Edit edits must be an array of objects with string old and new fields.");
  }
  if (args.tag != null && typeof args.tag !== "string") {
    throw new Error("Edit tag must be a 4-hex string from the current file snapshot.");
  }
  return args;
}
