import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CodeshapeEngineError,
  CodeshapeTimeoutError,
  SubprocessCodeshapeEngine,
  resolveCodeshapeBinary,
} from "../src/engine.ts";
import { sha256Hex } from "../src/replay-guard.ts";
import { LAYOUT_MODES } from "../src/types.ts";
import { waitForPidGone } from "./support/process-helpers.ts";
import { requireTestCodeshapeBinary } from "./support/test-binary.ts";

const CORPUS = [
  "When a plugin transforms outbound agent prose deterministically, it must preserve fenced code blocks, Markdown tables, and rich delivery directives without altering their bytes.",
  "",
  "Although clause-aware layout improves scanability across narrow viewports, repeating the pass on already-shaped text flattens continuation indentation unless guarded.",
].join("\n");

test("resolveCodeshapeBinary prefers config binaryPath > CODESHAPE_BIN > PATH default", () => {
  assert.equal(
    resolveCodeshapeBinary({
      binaryPath: "/custom/bin/codeshape",
      env: { CODESHAPE_BIN: "/env/bin/codeshape" },
    }),
    "/custom/bin/codeshape",
  );
  assert.equal(
    resolveCodeshapeBinary({
      env: { CODESHAPE_BIN: "/env/bin/codeshape" },
    }),
    "/env/bin/codeshape",
  );
  assert.equal(
    resolveCodeshapeBinary({
      binaryPath: "   ",
      env: {},
    }),
    "codeshape",
  );
  assert.equal(
    resolveCodeshapeBinary({
      binaryPath: "/bad\0bin",
      env: { CODESHAPE_BIN: "/env/codeshape" },
    }),
    "/env/codeshape",
  );
});

test("SubprocessCodeshapeEngine achieves byte-for-byte CLI parity across all 4 layouts and widths", async () => {
  const bin = requireTestCodeshapeBinary();
  const engine = new SubprocessCodeshapeEngine({ binaryPath: bin });

  // Empty and whitespace inputs match CLI 0-byte contract.
  assert.equal(await engine.shape("", { layout: "codeshape", width: 56, timeoutMs: 1500 }), "");
  assert.equal(await engine.shape("   \n\t  ", { layout: "codeshape", width: 56, timeoutMs: 1500 }), "");

  for (const layout of LAYOUT_MODES) {
    for (const width of [40, 56, 80]) {
      const cli = spawnSync(bin, ["--layout", layout, "--width", String(width)], {
        input: CORPUS,
        encoding: "utf8",
      });
      assert.equal(cli.status, 0, `CLI failed for ${layout}/${width}: ${cli.stderr}`);

      const first = await engine.shape(CORPUS, { layout, width, timeoutMs: 1500 });
      const second = await engine.shape(CORPUS, { layout, width, timeoutMs: 1500 });

      assert.equal(first, cli.stdout, `parity mismatch for ${layout}/${width}`);
      assert.equal(sha256Hex(first), sha256Hex(second), `non-deterministic output for ${layout}/${width}`);
    }
  }

  // Empirical check: codeshape layout is deterministic but not idempotent.
  const pass1 = await engine.shape(CORPUS, { layout: "codeshape", width: 56, timeoutMs: 1500 });
  const pass2 = await engine.shape(pass1, { layout: "codeshape", width: 56, timeoutMs: 1500 });
  assert.notEqual(pass2, pass1, "expected second pass on codeshape output to differ (non-idempotent)");
});

test("SubprocessCodeshapeEngine surfaces ENOENT and non-zero exit codes cleanly", async () => {
  const missing = new SubprocessCodeshapeEngine({ binaryPath: "/nonexistent/codeshape-binary-xyz" });
  await assert.rejects(
    () => missing.shape("Hello world", { layout: "codeshape", width: 56, timeoutMs: 1500 }),
    (err: unknown) => err instanceof CodeshapeEngineError && err.code === "ENOENT",
  );

  const dir = mkdtempSync(join(tmpdir(), "codeshape-exit-"));
  try {
    const script = join(dir, "fail.sh");
    writeFileSync(script, "#!/bin/sh\necho 'simulated failure' >&2\nexit 2\n", "utf8");
    chmodSync(script, 0o755);

    const failing = new SubprocessCodeshapeEngine({ binaryPath: script });
    await assert.rejects(
      () => failing.shape("Hello world", { layout: "codeshape", width: 56, timeoutMs: 1500 }),
      (err: unknown) =>
        err instanceof CodeshapeEngineError &&
        err.exitCode === 2 &&
        err.stderr.includes("simulated failure"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SubprocessCodeshapeEngine kills stalled child and grandchild processes on timeout with zero leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codeshape-timeout-"));
  try {
    const pidFile = join(dir, "pids.txt");
    const script = join(dir, "stall.sh");
    // Spawn a background grandchild sleep and record both PIDs before waiting.
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        "sleep 60 &",
        "CHILD_PID=$!",
        `printf '%s %s\n' "$$" "$CHILD_PID" > ${JSON.stringify(pidFile)}`,
        "wait",
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(script, 0o755);

    const stalled = new SubprocessCodeshapeEngine({ binaryPath: script });
    await assert.rejects(
      () => stalled.shape("Hello world", { layout: "codeshape", width: 56, timeoutMs: 150 }),
      (err: unknown) => err instanceof CodeshapeTimeoutError && err.code === "TIMEOUT",
    );

    const recorded = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
    assert.equal(recorded.length, 2);
    for (const pid of recorded) {
      assert.equal(Number.isInteger(pid) && pid > 0, true);
      assert.equal(await waitForPidGone(pid), true, `leaked process pid=${pid} after timeout SIGKILL`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SubprocessCodeshapeEngine enforces maxOutputBytes and kills runaway stdout cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codeshape-outcap-"));
  try {
    const script = join(dir, "flood.sh");
    writeFileSync(
      script,
      "#!/bin/sh\nhead -c 65536 /dev/zero | tr '\\0' 'A'\nsleep 10\n",
      "utf8",
    );
    chmodSync(script, 0o755);

    const floodEngine = new SubprocessCodeshapeEngine({
      binaryPath: script,
      maxOutputBytes: 1024,
    });
    await assert.rejects(
      () => floodEngine.shape("Hello world", { layout: "codeshape", width: 56, timeoutMs: 1500 }),
      (err: unknown) => err instanceof CodeshapeEngineError && err.code === "OUTPUT_LIMIT",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
