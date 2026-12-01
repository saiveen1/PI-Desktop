import { lstat, realpath } from "node:fs/promises";

// A folded key only selects candidates. Never use it as filesystem identity.
function drivePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return;
  const path = value.replaceAll("\\", "/").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
  if (!/^[a-z]:\//i.test(path)) return;
  const parts = path.slice(3).replace(/\/+$/, "").split("/");
  if (parts.some(part => !part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(part))) return;
  return path.slice(0, 3) + parts.join("/");
}

async function directoryIdentity(path: string): Promise<string | undefined> {
  // Inspect parents before children. Do not follow an old junction/symlink to
  // a different project (or network share) to recover a presentation setting.
  let prefix = path.slice(0, 2);
  for (const segment of path.slice(3).split("/")) {
    prefix += `/${segment}`;
    const info = await lstat(prefix);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
  }
  return drivePath(await realpath(path));
}

export async function verifiedProjectCaseAliases(
  projects: readonly { path: string }[], candidates: unknown,
  platform = process.platform, identify = directoryIdentity,
): Promise<Record<string, string>> {
  const aliases: Record<string, string> = {};
  if (platform !== "win32" || !Array.isArray(candidates) || candidates.length > 4096) return aliases;
  const owners = new Map<string, string | null>();
  for (const project of projects) {
    const path = drivePath(project.path);
    if (!path) continue;
    const key = path.toLowerCase();
    if (!owners.has(key)) owners.set(key, path);
    else if (owners.get(key) !== path) owners.set(key, null);
  }
  for (const raw of new Set(candidates)) {
    const path = drivePath(raw);
    const owner = path && owners.get(path.toLowerCase());
    if (!path || !owner || owner === path) continue;
    try {
      // Even an unregistered case-sensitive sibling must remain independent.
      // The exact native path must be the registered path, not a third target.
      if (await identify(path) === owner && await identify(owner) === owner) aliases[path] = owner;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EBUSY", "ELOOP"].includes(code ?? "")) throw error;
    }
  }
  return aliases;
}
