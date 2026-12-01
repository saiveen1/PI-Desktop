import { expect, it } from "vitest";
import { requestInstructionSources } from "./request-instruction-sources.js";

it("snapshots the active identity only, alongside distinct external instruction sources", () => {
  const sections = { runtime: "active body + baseline", "skill:one": "catalog entry" };
  const persona = { version: 1 as const, definition: { id: "p", name: "One", prompt: "active body" }, revision: "a".repeat(64), inheritToSubagents: false };
  const files = { replace: "inactive identity", append: "more" };
  const sources = requestInstructionSources(sections, persona, files, { entries: [{ source: "AGENTS.md", content: "project rule" }] }, "memory", "mode text");
  sections.runtime = "subsequent turn";
  expect(sources).toEqual({ persona: "active body", "APPEND_SYSTEM.md": "more", "project:AGENTS.md": "project rule", "project-memory": "memory", mode: "mode text", runtime: "active body + baseline", "skill:one": "catalog entry" });
  expect(requestInstructionSources({}, undefined, files)).toEqual({ "SYSTEM.md": "inactive identity", "APPEND_SYSTEM.md": "more" });
});
