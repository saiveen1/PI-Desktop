import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { verifiedProjectCaseAliases } from "../electron/main/project-case-aliases.ts";
import { recoverProjectLayout, reconcileProjectLayout, currentProjectAliases, projectDisplaySessions } from "../src/lib/project-layout-identity.ts";
import { loadSidebarPreferences, sidebarPreferencesState } from "../src/lib/sidebar-preferences.ts";
import { buildProjectIndex, countProjectSessions, filterArchiveItems } from "../src/lib/project-archive.ts";
import { collectSessionProjects } from "../src/lib/session-projects.ts";

const server = "D:/Code/Server";
const research = `${server}/gateways/prompt-gateway/research`;
const lower = p => p.replace("/Server", "/server");
const catalog = [server, research].map(path => ({ path }));
const groups = catalog.map(({ path }) => ({ id: `legacy:${path}`, name: path.split("/").at(-1), primaryPath: path,
  roots: [{ path, position: 0, name: path }], lastOpenedAt: 0, pinned: false, legacy: true }));
const identify = async path => path.replace("/server", "/Server");

test("verified Windows layout restores one tab per owner and finds jb with both sessions in Archive", async () => {
  const saved = loadSidebarPreferences({ openProjectPaths: [lower(research), research, lower(server), server].map(p => p.replaceAll("/", "\\")),
    projectMeta: { [lower(research)]: { name: "jb", pinned: true, collapsed: true, order: 7 }, [research]: { pinned: false, order: 0 } } });
  const raw = [lower(research), research].map((projectPath, i) => ({ id: `s${i}`, title: `Chat ${i}`, projectPath,
    createdAt: "2026-01-01", updatedAt: "2026-01-01" }));
  const layout = await recoverProjectLayout(() => saved, raw, async paths => ({ aliases: await verifiedProjectCaseAliases(catalog, paths, "win32", identify) }));
  const sidebar = sidebarPreferencesState({ ...saved, ...layout });
  assert.deepEqual(sidebar.openProjects.map(p => [p.path, p.name]), [[research, "jb"], [server, "Server"]]);
  assert.deepEqual(layout.projectMeta, { [research]: { name: "jb", pinned: false, collapsed: true, order: 0 } });
  const sessions = projectDisplaySessions(raw, currentProjectAliases(layout.projectCaseAliases, groups));
  const items = buildProjectIndex({ durableProjects: groups, recents: [], sessionProjects: collectSessionProjects(sessions), projectMeta: layout.projectMeta });
  assert.deepEqual(filterArchiveItems(items, sessions, "jb").map(p => [p.path, p.name]), [[research, "jb"]]);
  assert.equal(countProjectSessions(items, sessions).get(research), 2);
  assert.deepEqual(raw.map(s => s.projectPath), [lower(research), research]);
  const next = reconcileProjectLayout({ ...layout, openProjectPaths: [server], projectMeta: { ...layout.projectMeta,
    [research]: { name: "canonical" }, [lower(research)]: { name: "alias" } } }, layout.projectCaseAliases);
  assert.deepEqual(next.openProjectPaths, [server]);
  assert.equal(next.projectMeta[research].name, "canonical");
  assert.deepEqual(reconcileProjectLayout({ ...next, openProjectPaths: [server, lower(research), research] }, layout.projectCaseAliases).openProjectPaths, [server, research]);
});

test("a folded string is not proof: missing, retargeted, separate, ambiguous or remote paths are not aliases", async () => {
  const path = lower(research);
  for (const native of [undefined, path, "D:/unrelated"]) {
    assert.deepEqual(await verifiedProjectCaseAliases(catalog, [path], "win32", async () => native), {});
  }
  const forbidden = async () => { assert.fail("must not probe this path"); };
  assert.deepEqual(await verifiedProjectCaseAliases([...catalog, { path }], [path, research.toUpperCase()], "win32", forbidden), {});
  assert.deepEqual(await verifiedProjectCaseAliases(catalog, [path], "linux", forbidden), {});
  const unsafe = ["remote-project:server", "//host/share/server", "/Code/server", "D:/Code/server/../Server"];
  assert.deepEqual(await verifiedProjectCaseAliases([...catalog, ...unsafe.map(path => ({ path }))], [...unsafe.map(p => p.toUpperCase()), "D:/Code/other/research"], "win32", forbidden), {});
  assert.deepEqual(currentProjectAliases({ [path]: research }, [...groups, { roots: [{ path }] }]), {});
});

test("Windows native verifier accepts real case aliases but not junctions", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-project-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "Server");
  await mkdir(dir);
  const owner = (await realpath(dir)).replaceAll("\\", "/");
  const alias = owner.replace(/\/Server$/, "/server");
  try { await realpath(alias); } catch { t.skip("case-sensitive temp directory"); return; }
  assert.deepEqual(await verifiedProjectCaseAliases([{ path: owner }], [alias]), { [alias]: owner });
  const junction = join(root, "Link");
  await symlink(dir, junction, "junction");
  const stored = junction.replaceAll("\\", "/");
  assert.deepEqual(await verifiedProjectCaseAliases([{ path: stored }], [stored.replace(/\/Link$/, "/link")]), {});
});
