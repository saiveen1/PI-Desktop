import { assistantContent } from "./agent-messages.js";

const FORWARD_INTENT = [
  /\b(?:about to|going to|will|next|then|still(?: need| have to)?|remaining|left to|working on|writing|reading|updating|implementing|checking|running|creating|fixing|reviewing|proceed(?:ing)?|continu(?:e|ing)|starting|moving on)\b/i,
  /(?:接下来|下一步|还需要|仍需|剩下|正在|将要|继续|开始)/i,
];
const TERMINAL_LEAD = /^(?:done|all done|complete(?:d)?|finished|implemented|resolved|verified|successful(?:ly)?|the (?:approved )?(?:plan|goal) is complete)\b/i;

/** Existing approved-execution heuristic; ordinary tasks use the stricter early-end policy. */
export function isProgressOnlyAssistantTurn(message: unknown): boolean {
  if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") return false;
  const content = "content" in message ? message.content : undefined;
  if (Array.isArray(content) && content.some(part => part?.type === "toolCall")) return false;
  const response = assistantContent(content);
  const text = response.text.trim();
  if (!text && response.transcript?.text.trim()) return true;
  const forward = (value: string) => FORWARD_INTENT.some(pattern => pattern.test(value));
  if (response.hasFinalAnswer || !text || !forward(text)) return false;
  return !TERMINAL_LEAD.test(text) || forward(text.replace(TERMINAL_LEAD, ""));
}
