import { promptBaselineText, type PromptBaseline } from "@pi-desktop/shared";
import type { PluginSkillDef } from "./plugin-skills.js";

export type { PluginSkillDef };

/** Tool the model calls to pull a skill document into context on demand. */
export const SKILL_TOOL_NAME = "Skill";

/**
 * Render the skill catalog for the system prompt (D174: skills are
 * model-invoked). Only id/name/description ship up front — the body is loaded
 * through the `Skill` tool when the model decides a skill applies, so a long
 * document costs nothing until it is needed.
 */
const skillsHeader = (baseline?: PromptBaseline) => promptBaselineText(baseline, "skills-header", { skillTool: SKILL_TOOL_NAME });

export const SKILL_SECTION_PREFIX = "skill:";

function skillEntry(skill: PluginSkillDef): string {
  const description = skill.description?.trim();
  return `- \`${skill.id}\` — ${skill.name}${description ? `: ${description}` : ""}`;
}

/** Stable entry identities let Pi append only the changed or revoked skill. */
export function pluginSkillsPromptSections(skills: readonly PluginSkillDef[], baseline?: PromptBaseline): Record<string, string> {
  if (!skills.length) return {};
  return Object.fromEntries([
    ["skills", skillsHeader(baseline)],
    ...[...skills].sort((a, b) => a.id.localeCompare(b.id))
      .map((skill) => [`${SKILL_SECTION_PREFIX}${skill.id}`, skillEntry(skill)]),
  ]);
}

export function pluginSkillsPrompt(skills: PluginSkillDef[], baseline?: PromptBaseline): string | undefined {
  if (!skills.length) return undefined;
  return [skillsHeader(baseline), skills.map(skillEntry).join("\n")].filter(Boolean).join("\n\n");
}
