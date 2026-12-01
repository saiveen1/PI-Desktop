import { useMemo } from "react";
import { useAppStore } from "../../stores/app-store";
import { currentProjectAliases, projectDisplaySessions } from "../../lib/project-layout-identity";

export function useProjectDisplaySessions(groups: readonly { roots: readonly { path: string }[] }[]) {
  const sourceSessions = useAppStore(state => state.sessions);
  const verified = useAppStore(state => state.projectCaseAliases);
  const aliases = useMemo(() => currentProjectAliases(verified, groups), [verified, groups]);
  const sessions = useMemo(() => projectDisplaySessions(sourceSessions, aliases), [sourceSessions, aliases]);
  return { sourceSessions, sessions, aliases };
}
