import { expect, it } from "vitest";
import { ParentGitObservation } from "./delegation-work-ownership.js";

const args = { command: "git status --short" };
const success = { ok: true, content: { exitCode: 0, stdout: " M private-name.txt\n" } };

it("reports only a historical observation for the same turn and workspace, without disclosing output", () => {
  const seen = new ParentGitObservation();
  seen.observe(1, "workspace", args, success);
  expect(seen.describe(1, "workspace", false)).toContain("output listed changes");
  expect(seen.describe(1, "workspace", false)).not.toContain("private-name");
  expect(seen.describe(2, "workspace", false)).toBeUndefined();
  expect(seen.describe(1, "other", false)).toBeUndefined();
  expect(seen.describe(1, "workspace", true)).not.toContain("Parent observed");
  seen.observe(1, "workspace", args, { ...success, denied: true });
  expect(seen.describe(1, "workspace", false)).toBeUndefined();
});

it.each([
  { args: { ...args, runInBackground: true }, result: success },
  { args: { command: "git status --short; true" }, result: success },
  { args, result: { ...success, ok: false } },
  { args, result: { ...success, isError: true } },
  { args, result: { ok: true, content: { exitCode: 1, stdout: "" } } },
  { args, result: { ok: true, content: {} } },
])("does not invent a receipt for ambiguous or unsuccessful preflight %#", ({ args, result }) => {
  const seen = new ParentGitObservation();
  seen.observe(1, "workspace", args, result);
  expect(seen.describe(1, "workspace", false)).toBeUndefined();
});
