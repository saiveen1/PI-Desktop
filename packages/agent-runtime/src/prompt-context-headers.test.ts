import { expect, it } from "vitest";
import { pluginSkillsPrompt, pluginSkillsPromptSections } from "./plugin-skills-prompt.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import { projectMemoryPrompt } from "./project-memory-prompt.js";

it("blank baseline headers never erase the external material they introduce", () => {
  const blank = { version: 1 as const, overrides: {}, replacement: "" };
  const skills = [{ id: "review", name: "Review" }];
  expect(pluginSkillsPromptSections(skills, blank)).toEqual({ skills: "", "skill:review": "- `review` — Review" });
  expect(pluginSkillsPrompt(skills, blank)).toBe("- `review` — Review");
  expect(projectInstructionsPrompt({ entries: [{ source: "AGENTS.md", content: "preserve me" }] }, blank)).toBe("## AGENTS.md\n\npreserve me");
  expect(projectMemoryPrompt("my notes", blank)).toBe("my notes");
  expect(projectMemoryPrompt("my notes", { version: 1, overrides: { "project-memory-header": "Custom:" } })).toBe("Custom:\n\nmy notes");
});
