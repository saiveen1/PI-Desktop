import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { normalizeChatRefPath } from "@pi-desktop/host-runtime";

/**
 * The two roots a chat reference can mean for an isolated session: the checkout
 * the user sees (the worktree) and the parent checkout the project identity
 * still points at (ADR 0329).
 */
export type WorktreeRefContext = { worktree: string; parent: string };

/**
 * Rewrite an absolute chat reference that points into the parent checkout onto
 * the same relative path inside the session's worktree.
 *
 * References can be produced before isolation or by producers that only know
 * the project path (project instructions, MCP tools, an attachment captured
 * from the parent checkout). The session's files live in the worktree, so the
 * original path is outside the allowed roots and the click fails even though
 * the branch has the same file or explicitly linked directory. Relative
 * references, paths already inside the worktree, and paths with no worktree
 * counterpart are returned unchanged.
 */
export async function rebaseWorktreeRef(
  ref: string,
  context: WorktreeRefContext | null,
  { allowDirectory = false }: { allowDirectory?: boolean } = {},
): Promise<string> {
  const path = normalizeChatRefPath(ref);
  if (!context || !isAbsolute(path)) return ref;
  const absolute = resolve(path);
  if (relativeWithin(context.worktree, absolute) !== null) return ref;
  const relativePath = relativeWithin(context.parent, absolute);
  if (relativePath === null || (!relativePath && !allowDirectory)) return ref;
  const candidate = resolve(context.worktree, ...relativePath.split("/"));
  try {
    const target = await stat(candidate);
    return target.isFile() || (allowDirectory && target.isDirectory()) ? candidate : ref;
  } catch {
    return ref;
  }
}

/**
 * The project UI treats Windows and macOS paths as case-insensitive, and a
 * reference may use either separator. Compare in normalized form without
 * changing the spelling returned to the caller.
 */
function relativeWithin(root: string, candidate: string): string | null {
  const rootPath = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const candidatePath = candidate.replaceAll("\\", "/");
  const caseInsensitive = process.platform !== "linux";
  const normalizedRoot = caseInsensitive ? rootPath.toLowerCase() : rootPath;
  const normalizedCandidate = caseInsensitive
    ? candidatePath.toLowerCase()
    : candidatePath;
  if (normalizedCandidate === normalizedRoot) return "";
  if (!normalizedCandidate.startsWith(`${normalizedRoot}/`)) return null;
  return candidatePath.slice(rootPath.length + 1);
}
