import { execFile } from "node:child_process";

/** A build that takes this long is stuck; it's stopped, so a later change can start another. */
const TIMEOUT_MS = 5 * 60_000;
/** An import waits for services on the LAN, and for another import under way, so it gets longer. */
const IMPORT_TIMEOUT_MS = 15 * 60_000;

/**
 * Runs `work` one at a time. Requests during a run share the one after it, since the run under way may have read
 * things as they were before what they're asking about.
 */
export function oneAtATime<T>(work: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  let next: Promise<T> | undefined;
  const start = (): Promise<T> => (running = work().finally(() => { running = undefined; }));
  return () => {
    if (!running) return start();
    const after = () => {
      next = undefined;
      return start();
    };
    return (next ??= running.then(after, after));
  };
}

/**
 * Rebuilds the public snapshot in a process of its own. A build takes seconds (most of it formatting
 * citations) and is synchronous throughout, so in the server's process it would hold up every request.
 *
 * Returns a function that asks for a rebuild and returns at once. One runs at a time: any asked for
 * while it runs become one more after it, since it may have read the store before their change. A
 * failure is logged and leaves the old snapshot in place; the next change or import builds it again. A build starts
 * `settle` ms after it's asked for, so changes made together (quotes saved one after another) share one.
 */
export function snapshotRebuilder(command: string, args: string[], log: (line: string) => void = console.error, timeout = TIMEOUT_MS, settle = 0): () => void {
  let running = false;
  let waiting = false;
  let again = false;
  const start = () => {
    waiting = false;
    running = true;
    again = false;
    execFile(command, args, { timeout, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      running = false;
      if (error) log(`Public snapshot not rebuilt: ${error.killed ? `stopped after ${timeout / 1000} seconds` : stderr.trim() || error.message}`);
      else if (stdout.trim()) log(stdout.trim());
      if (again) soon();
    });
  };
  const soon = () => {
    if (!settle) return start();
    waiting = true;
    setTimeout(start, settle);
  };
  return () => {
    if (running) again = true;
    else if (!waiting) soon();
  };
}

export interface ImportOutcome { ok: boolean; at: string; output: string }
export interface Importer { run: () => Promise<ImportOutcome>; status: () => { running: boolean; last: ImportOutcome | null } }

/**
 * Runs the import on request, in a process of its own as the timer does: it reads Zotero's new and changed quote
 * notes, follows the other services, and builds the public snapshot. `run` resolves when it's done, and never rejects:
 * a failure is an outcome, with what the import said.
 */
export function importer(command: string, args: string[], log: (line: string) => void = console.error, timeout = IMPORT_TIMEOUT_MS): Importer {
  let last: ImportOutcome | null = null;
  let running = false;
  const run = oneAtATime(() => new Promise<ImportOutcome>((resolve) => {
    running = true;
    execFile(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      running = false;
      const failed = error ? (error.killed ? `stopped after ${timeout / 1000} seconds` : stderr.trim() || error.message) : "";
      last = { ok: !error, at: new Date().toISOString(), output: [stdout.trim(), error ? failed : stderr.trim()].filter(Boolean).join("\n") };
      log(error ? `Import on request failed: ${failed}` : "Import on request finished.");
      resolve(last);
    });
  }));
  return { run, status: () => ({ running, last }) };
}
