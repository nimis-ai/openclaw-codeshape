import assert from "node:assert/strict";
import test from "node:test";
import { ReplayGuard, sha256Hex } from "../src/replay-guard.ts";

test("ReplayGuard matches exact (runId, kind, sha256(output)) and ignores missing runId", () => {
  const guard = new ReplayGuard(8);
  const shaped = "First clause,\n  second clause.";

  assert.equal(guard.has(undefined, "final", shaped), false);
  guard.record(undefined, "final", shaped);
  assert.equal(guard.size, 0);

  guard.record("run-1", "final", shaped);
  assert.equal(guard.has("run-1", "final", shaped), true);
  assert.equal(guard.hasHash("run-1", "final", sha256Hex(shaped)), true);
  assert.equal(guard.has("run-1", "block", shaped), false);
  assert.equal(guard.has("run-2", "final", shaped), false);
  assert.equal(guard.has("run-1", "final", shaped + " extra"), false);
});

test("ReplayGuard evicts least-recently-used entries when capacity is exceeded", () => {
  const guard = new ReplayGuard(2);
  guard.record("run-1", "final", "alpha");
  guard.record("run-2", "final", "beta");

  // Touch run-1 so run-2 becomes the LRU candidate.
  assert.equal(guard.has("run-1", "final", "alpha"), true);

  guard.record("run-3", "final", "gamma");
  assert.equal(guard.size, 2);
  assert.equal(guard.has("run-2", "final", "beta"), false);
  assert.equal(guard.has("run-1", "final", "alpha"), true);
  assert.equal(guard.has("run-3", "final", "gamma"), true);
});
