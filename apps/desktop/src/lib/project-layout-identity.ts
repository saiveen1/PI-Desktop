import { normalizeProjectPath, type ProjectMeta } from "./sidebar-preferences.ts";
import { loadRecentProjects } from "./recent-projects.ts";
import { isRemoteSession } from "./remote-session-safety.ts";
import type { SessionSummary } from "@pi-desktop/shared";

type Layout = { openProjectPaths: string[]; projectMeta: Record<string, ProjectMeta> };
type Aliases = Readonly<Record<string, string>>;

export function projectDisplayPath(path: string, aliases?: Aliases): string {
  const key = normalizeProjectPath(path);
  return key && aliases && Object.hasOwn(aliases, key) ? aliases[key] : path;
}

// A refreshed catalog can remove an owner or add a formerly absent sibling.
// In either case a startup receipt must no longer redirect a displayed row.
export function currentProjectAliases(aliases: Aliases | undefined, groups: readonly { roots: readonly { path: string }[] }[]): Aliases {
  if (!aliases || !Object.keys(aliases).length) return {};
  const roots = new Set(groups.flatMap(group => group.roots.map(root => normalizeProjectPath(root.path))));
  return Object.fromEntries(Object.entries(aliases).filter(([path, owner]) => !roots.has(path) && roots.has(owner)));
}

export function projectDisplaySessions(sessions: SessionSummary[], aliases: Aliases): SessionSummary[] {
  if (!Object.keys(aliases).length) return sessions;
  return sessions.map(session => {
    if (!session.projectPath || isRemoteSession(session)) return session;
    const path = projectDisplayPath(session.projectPath, aliases);
    return path === session.projectPath ? session : { ...session, projectPath: path };
  });
}

export function reconcileProjectLayout(layout: Layout, aliases: Aliases) {
  const projectMeta = { ...layout.projectMeta };
  for (const alias of Object.keys(aliases).sort()) {
    if (!Object.hasOwn(projectMeta, alias)) continue;
    const owner = aliases[alias];
    projectMeta[owner] = { ...projectMeta[alias], ...projectMeta[owner] };
    delete projectMeta[alias];
  }
  const seen = new Set<string>();
  const openProjectPaths = layout.openProjectPaths.flatMap(path => {
    const displayPath = projectDisplayPath(path, aliases);
    const key = normalizeProjectPath(displayPath);
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [displayPath];
  });
  const projectCollapsed = Object.fromEntries(Object.entries(projectMeta)
    .filter(([, meta]) => meta.collapsed === true).map(([path]) => [path, true]));
  return { openProjectPaths, projectMeta, projectCollapsed, projectCaseAliases: aliases };
}

export async function recoverProjectLayout(
  get: () => Layout,
  sessions: readonly SessionSummary[],
  list: (paths: string[]) => Promise<{ aliases?: Record<string, string> }>,
) {
  const layout = get();
  const candidates = new Set([
    ...layout.openProjectPaths, ...Object.keys(layout.projectMeta),
    ...loadRecentProjects().filter(project => !project.remote).map(project => project.path),
    ...sessions.filter(session => !isRemoteSession(session))
      .map(session => session.projectPath),
  ].map(normalizeProjectPath).filter((path): path is string => !!path && /^[a-z]:\//i.test(path)));
  let aliases: Aliases = {};
  if (candidates.size) {
    try { aliases = (await list([...candidates])).aliases ?? {}; }
    catch { console.warn("Project alias verification unavailable; retaining exact project paths."); }
  }
  // Use the current layout: an explicit close/rename during verification wins.
  return reconcileProjectLayout(get(), aliases);
}
