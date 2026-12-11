import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isOnPath(command: string): boolean {
  const probe = spawnSync(command, ["--help"], { stdio: "ignore" });
  return probe.error === undefined && probe.status === 0;
}

/**
 * Locates the codeshape binary for integration tests without hardcoding
 * user home paths:
 *   1. CODESHAPE_BIN env var
 *   2. `codeshape` on PATH
 *   3. Relative sibling checkout ../codeshape-cli/zig-out/bin/codeshape
 */
export function findTestCodeshapeBinary(): string | null {
  const fromEnv = process.env.CODESHAPE_BIN?.trim();
  if (fromEnv && isExecutableFile(fromEnv)) {
    return fromEnv;
  }
  if (isOnPath("codeshape")) {
    return "codeshape";
  }
  const sibling = resolve(REPO_ROOT, "..", "codeshape-cli", "zig-out", "bin", "codeshape");
  if (isExecutableFile(sibling)) {
    return sibling;
  }
  return null;
}

export function requireTestCodeshapeBinary(): string {
  const bin = findTestCodeshapeBinary();
  if (!bin) {
    throw new Error(
      "codeshape binary not found for tests; set CODESHAPE_BIN or put codeshape on PATH",
    );
  }
  return bin;
}
