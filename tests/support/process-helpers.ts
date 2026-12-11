import { readFileSync } from "node:fs";

export function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  // On Linux, a killed grandchild briefly stays in zombie ("Z") state while
  // PID 1 reaps it; check /proc/<pid>/stat when available.
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      const state = closeParen >= 0 ? stat.slice(closeParen + 2, closeParen + 3) : "";
      if (state === "Z" || state === "X") {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Waits up to maxWaitMs for a killed process (or transient grandchild zombie)
 * to finish reaping. Returns true once dead, false if still alive (leaked).
 */
export async function waitForPidGone(pid: number, maxWaitMs = 250): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() <= deadline) {
    if (!isPidRunning(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return !isPidRunning(pid);
}
