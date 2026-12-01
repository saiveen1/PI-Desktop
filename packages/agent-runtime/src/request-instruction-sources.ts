import type { SessionPersona } from "@pi-desktop/shared";
import type { CustomSystemPrompt } from "./custom-system-prompt.js";
import type { ProjectInstructions } from "./project-instructions.js";

/** Candidates for exact matches in this physical attempt, not a reconstructed
 * request. Never persist these values independently of the observed payload. */
export function requestInstructionSources(sections: Readonly<Record<string, string>>, persona?: SessionPersona,
  files?: CustomSystemPrompt, project?: ProjectInstructions, memory?: string, mode?: string): Readonly<Record<string, string>> {
  const candidates: Record<string, string> = Object.create(null);
  const add = (label: string, text?: string) => { if (text?.trim()) candidates[label] = text.trim(); };
  if (persona) add("persona", persona.definition.prompt);
  else add("SYSTEM.md", files?.replace);
  add("APPEND_SYSTEM.md", files?.append);
  add("mode", mode);
  for (const entry of project?.entries ?? []) add(`project:${entry.source}`, entry.content);
  add("project-memory", memory);
  // Runtime can include a selected persona: a match is a composite block,
  // not proof that every byte of it came from the shipped product baseline.
  for (const [key, text] of Object.entries(sections)) add(key, text);
  return candidates;
}
