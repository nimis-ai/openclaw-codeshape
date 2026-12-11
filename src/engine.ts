import { spawn, type ChildProcess } from "node:child_process";
import { isLayoutMode } from "./config.ts";
import type { CodeshapeEngine, ShapeOptions } from "./types.ts";

const DEFAULT_MAX_OUTPUT_FLOOR_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const KILL_REAP_GRACE_MS = 100;

export class CodeshapeEngineError extends Error {
  readonly code: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(
    message: string,
    details: {
      code: string;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
    },
  ) {
    super(message);
    this.name = "CodeshapeEngineError";
    this.code = details.code;
    this.exitCode = details.exitCode ?? null;
    this.signal = details.signal ?? null;
    this.stderr = details.stderr ?? "";
  }
}

export class CodeshapeTimeoutError extends CodeshapeEngineError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`codeshape engine timed out after ${timeoutMs}ms`, {
      code: "TIMEOUT",
      exitCode: null,
      signal: "SIGKILL",
    });
    this.name = "CodeshapeTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export interface BinaryDiscoveryOptions {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Discovers the codeshape executable in strict priority order:
 *   1. Explicit plugin config binaryPath
 *   2. CODESHAPE_BIN environment variable
 *   3. `codeshape` resolved via PATH
 */
export function resolveCodeshapeBinary(options: BinaryDiscoveryOptions = {}): string {
  const fromConfig = options.binaryPath?.trim();
  if (fromConfig && !fromConfig.includes("\0")) {
    return fromConfig;
  }
  const env = options.env ?? process.env;
  const fromEnv = env.CODESHAPE_BIN?.trim();
  if (fromEnv && !fromEnv.includes("\0")) {
    return fromEnv;
  }
  return "codeshape";
}

function forceKillProcessTree(child: ChildProcess, detached: boolean): void {
  try {
    child.stdin?.destroy();
  } catch {
    // Ignore already-closed pipes.
  }
  try {
    child.stdout?.destroy();
  } catch {
    // Ignore already-closed pipes.
  }
  try {
    child.stderr?.destroy();
  } catch {
    // Ignore already-closed pipes.
  }

  const pid = child.pid;
  if (pid !== undefined && detached && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall back to direct child kill if group is already gone.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

export interface SubprocessEngineOptions {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxOutputBytes?: number;
}

/**
 * Subprocess adapter invoking the Zig `codeshape` CLI over stdin/stdout.
 * Enforces a hard SIGKILL timer and output size cap so hook timeouts never
 * leave lingering child processes behind.
 */
export class SubprocessCodeshapeEngine implements CodeshapeEngine {
  readonly name = "subprocess";
  readonly #binaryPath?: string;
  readonly #env?: NodeJS.ProcessEnv;
  readonly #maxOutputBytes?: number;

  constructor(options: SubprocessEngineOptions = {}) {
    this.#binaryPath = options.binaryPath;
    this.#env = options.env;
    this.#maxOutputBytes = options.maxOutputBytes;
  }

  resolveBinary(): string {
    return resolveCodeshapeBinary({
      binaryPath: this.#binaryPath,
      env: this.#env,
    });
  }

  shape(text: string, options: ShapeOptions): Promise<string> {
    if (!isLayoutMode(options.layout)) {
      return Promise.reject(
        new CodeshapeEngineError(`invalid layout mode: ${String(options.layout)}`, {
          code: "INVALID_OPTION",
        }),
      );
    }
    if (!Number.isInteger(options.width) || options.width < 1) {
      return Promise.reject(
        new CodeshapeEngineError(`invalid width: ${String(options.width)}`, {
          code: "INVALID_OPTION",
        }),
      );
    }
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      return Promise.reject(new CodeshapeTimeoutError(Math.max(0, options.timeoutMs)));
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new CodeshapeEngineError("codeshape invocation aborted", { code: "ABORTED" }),
      );
    }
    if (text.length === 0) {
      return Promise.resolve("");
    }

    const bin = this.resolveBinary();
    const args = ["--layout", options.layout, "--width", String(options.width)];
    const inputBuffer = Buffer.from(text, "utf8");
    const maxOutputBytes =
      this.#maxOutputBytes ??
      Math.max(DEFAULT_MAX_OUTPUT_FLOOR_BYTES, inputBuffer.byteLength * 4 + 65536);
    const detached = process.platform !== "win32";

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let pendingTerminationError: CodeshapeEngineError | null = null;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let reapTimer: ReturnType<typeof setTimeout> | undefined;

      const child = spawn(bin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached,
        env: this.#env ?? process.env,
      });

      const cleanupListeners = (): void => {
        clearTimeout(timeoutTimer);
        if (reapTimer !== undefined) {
          clearTimeout(reapTimer);
          reapTimer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
      };

      const finishResolve = (value: string): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        resolve(value);
      };

      const finishReject = (err: CodeshapeEngineError): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        reject(err);
      };

      const terminateAndReject = (err: CodeshapeEngineError): void => {
        if (settled || pendingTerminationError) {
          return;
        }
        pendingTerminationError = err;
        clearTimeout(timeoutTimer);
        options.signal?.removeEventListener("abort", onAbort);
        forceKillProcessTree(child, detached);
        // Wait briefly for the OS to reap SIGKILL before rejecting so callers
        // observe zero lingering processes immediately on rejection.
        reapTimer = setTimeout(() => {
          finishReject(err);
        }, KILL_REAP_GRACE_MS);
        reapTimer.unref();
      };

      const onAbort = (): void => {
        terminateAndReject(
          new CodeshapeEngineError("codeshape invocation aborted", {
            code: "ABORTED",
            signal: "SIGKILL",
          }),
        );
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        terminateAndReject(new CodeshapeTimeoutError(options.timeoutMs));
      }, options.timeoutMs);

      child.on("error", (err: NodeJS.ErrnoException) => {
        finishReject(
          new CodeshapeEngineError(`failed to spawn codeshape binary: ${err.code ?? err.message}`, {
            code: err.code ?? "SPAWN_ERROR",
          }),
        );
      });

      child.stdin.on("error", () => {
        // EPIPE is expected if the child exits early (for example exit code 2).
      });

      child.stdout.on("data", (chunk: Buffer) => {
        if (settled || pendingTerminationError) {
          return;
        }
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxOutputBytes) {
          terminateAndReject(
            new CodeshapeEngineError(
              `codeshape stdout exceeded ${maxOutputBytes} byte safety cap`,
              { code: "OUTPUT_LIMIT", signal: "SIGKILL" },
            ),
          );
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBytes >= MAX_STDERR_BYTES) {
          return;
        }
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      });

      child.on("close", (code, signal) => {
        if (pendingTerminationError) {
          finishReject(pendingTerminationError);
          return;
        }
        if (code === 0 && signal === null) {
          finishResolve(Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"));
          return;
        }
        const stderr = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
        finishReject(
          new CodeshapeEngineError(
            `codeshape exited unsuccessfully (code=${String(code)}, signal=${String(signal)})`,
            {
              code: code !== null ? `EXIT_${code}` : "SIGNAL",
              exitCode: code,
              signal,
              stderr,
            },
          ),
        );
      });

      child.stdin.end(inputBuffer);
    });
  }
}
