import { execFile } from "node:child_process";

/** A build that takes this long is stuck; it's stopped, so a later change can start another. */
const TIMEOUT_MS = 5 * 60_000;

/**
 * Rebuilds the public snapshot in a process of its own. A build takes seconds (most of it formatting
 * citations) and is synchronous throughout, so in the server's process it would hold up every request.
 *
 * Returns a function that asks for a rebuild and returns at once. One runs at a time: any asked for
 * while it runs become one more after it, since it may have read the store before their change. A
 * failure is logged and leaves the old snapshot in place; the next change or import builds it again.
 */
export function snapshotRebuilder(command: string, args: string[], log: (line: string) => void = console.error, timeout = TIMEOUT_MS): () => void {
  let running = false;
  let again = false;
  const start = () => {
    running = true;
    again = false;
    execFile(command, args, { timeout, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      running = false;
      if (error) log(`Public snapshot not rebuilt: ${error.killed ? `stopped after ${timeout / 1000} seconds` : stderr.trim() || error.message}`);
      else if (stdout.trim()) log(stdout.trim());
      if (again) start();
    });
  };
  return () => {
    if (running) again = true;
    else start();
  };
}
