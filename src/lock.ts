import Database from "better-sqlite3";

/**
 * Takes a lock other processes see, waiting up to `waitMs` for whoever has it, and returns what lets it go. It's a
 * write transaction on an empty database at `file`, so the system lets go of it however the process ends. The wait
 * blocks this process, so it's for commands, not the server.
 */
export function takeLock(file: string, waitMs: number, busy: string): () => void {
  const lock = new Database(file, { timeout: waitMs });
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") throw new Error(busy);
    throw error;
  }
  return () => void lock.close();
}
