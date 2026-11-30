import { expect, it } from "vitest";
import { delegationPolicySnapshot } from "./delegation-boundary.js";

it("carries detached capacity limits through the Host snapshot without inventing legacy fields", () => {
  const settings = {
    version: 1, approvalTimeoutSeconds: 60, models: [],
    limits: { maxDefinitions: 24, maxConcurrent: 12, maxResumableChainsPerAgent: 7 },
  };
  const snapshot = delegationPolicySnapshot({ revision: "r1", modelKeys: [], settings });
  expect(snapshot.settings?.limits).toEqual(settings.limits);
  settings.limits.maxConcurrent = 1;
  settings.limits.maxResumableChainsPerAgent = 100;
  expect(snapshot.settings?.limits?.maxConcurrent).toBe(12);
  expect(snapshot.settings?.limits?.maxResumableChainsPerAgent).toBe(7);
  expect(delegationPolicySnapshot({ revision: "r2", modelKeys: [], settings: {
    version: 1, approvalTimeoutSeconds: 60, models: [],
  } }).settings).not.toHaveProperty("limits");
  expect(delegationPolicySnapshot({ revision: "r3", modelKeys: [], settings: {
    ...settings, limits: { maxConcurrent: 12 },
  } }).settings?.limits).toEqual({ maxConcurrent: 12 });
});

it("rejects malformed capacity limits at the Host snapshot boundary", () => {
  const settings = { version: 1, approvalTimeoutSeconds: 60, models: [] };
  for (const limits of [null, { maxConcurrent: 0 }, { maxDefinitions: 129 }, { typo: 10 },
    ...[0, 101, 1.5, "2", null].map(maxResumableChainsPerAgent => ({ maxResumableChainsPerAgent })),
  ]) {
    expect(() => delegationPolicySnapshot({ revision: "bad", modelKeys: [], settings: { ...settings, limits } })).toThrow("Invalid delegation policy snapshot");
  }
});
