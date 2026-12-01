import type { SessionTodo } from "@pi-desktop/shared";

type ProgressItem = Pick<SessionTodo, "content" | "status">;
export type SummaryTranslate = (key: string, options?: Record<string, unknown>) => string;

export function todoProgress<T extends ProgressItem>(todos: readonly T[], t: SummaryTranslate) {
  const completed = todos.filter((todo) => todo.status === "completed").length;
  const cancelled = todos.filter((todo) => todo.status === "cancelled").length;
  const total = todos.length - cancelled;
  const current = todos.find((todo) => todo.status === "in_progress");
  const allCancelled = todos.length > 0 && total === 0;
  const finished = completed === total;
  return {
    label: allCancelled ? t("chat.todo.status.cancelled")
      : t(finished ? "chat.todo.completed" : "chat.todo.progress", { completed, total }),
    symbol: allCancelled ? "\u2298" : finished ? "\u2713" : "\u25d0",
    current,
  };
}
