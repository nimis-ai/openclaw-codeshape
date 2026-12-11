import { createHash } from "node:crypto";
import { DEFAULT_REPLAY_GUARD_CAPACITY, type PayloadKind } from "./types.ts";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Bounded LRU replay guard keyed by (runId, kind, sha256(output)).
 *
 * The codeshape engine is deterministic (f(x) == f(x)) but not idempotent
 * (f(f(x)) != f(x)): re-shaping already-shaped text flattens continuation
 * indentation. Recording emitted output hashes prevents retries or duplicate
 * dispatch paths from double-shaping the same payload.
 */
export class ReplayGuard {
  readonly #capacity: number;
  readonly #entries = new Map<string, true>();

  constructor(capacity = DEFAULT_REPLAY_GUARD_CAPACITY) {
    this.#capacity = Number.isInteger(capacity) && capacity > 0 ? capacity : DEFAULT_REPLAY_GUARD_CAPACITY;
  }

  get size(): number {
    return this.#entries.size;
  }

  get capacity(): number {
    return this.#capacity;
  }

  #key(runId: string, kind: PayloadKind, hash: string): string {
    return `${runId}\0${kind}\0${hash}`;
  }

  hasHash(runId: string | undefined, kind: PayloadKind, sha256: string): boolean {
    if (!runId) {
      return false;
    }
    const key = this.#key(runId, kind, sha256);
    if (!this.#entries.has(key)) {
      return false;
    }
    // Refresh recency for LRU eviction.
    this.#entries.delete(key);
    this.#entries.set(key, true);
    return true;
  }

  has(runId: string | undefined, kind: PayloadKind, text: string): boolean {
    if (!runId) {
      return false;
    }
    return this.hasHash(runId, kind, sha256Hex(text));
  }

  recordHash(runId: string | undefined, kind: PayloadKind, sha256: string): void {
    if (!runId) {
      return;
    }
    const key = this.#key(runId, kind, sha256);
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    }
    this.#entries.set(key, true);
    if (this.#entries.size > this.#capacity) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) {
        this.#entries.delete(oldest);
      }
    }
  }

  record(runId: string | undefined, kind: PayloadKind, outputText: string): void {
    if (!runId) {
      return;
    }
    this.recordHash(runId, kind, sha256Hex(outputText));
  }

  clear(): void {
    this.#entries.clear();
  }
}
