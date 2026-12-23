import type { Capture } from "./mcp.js";
import { followCalibreMatches, followReadingAliases, followReadingMatches, refreshCalibreBooks } from "./capture.js";
import { refreshPaperItems } from "./papers.js";
import { refreshReadingItems } from "./readings.js";

/**
 * Picks up works filed in Zotero now rather than at the next import: brings the Zotero mirror up to date, then reads
 * corpus-mcp's books feed and readings-mcp's items feed, and folds each work whose book or reading is filed into the
 * Zotero item's work. It also reads papers-mcp's items feed, so add_quote checks a paper just indexed against its PDF;
 * a paper is a Zotero item already, so it has nothing to fold. A service that just filed something asks for it with
 * POST /api/refresh (server.ts), as holdings-mcp, papers-mcp, and readings-mcp can be asked. Reading quote notes,
 * following anchors, and building the public snapshot stay with the import, which also catches anything a missed
 * request left.
 */

export interface WorkFold { work: number; into: number; title: string; quotes: number }
export interface RefreshResult {
  /** Works whose quotes moved to another work: the Zotero item's, or the reading theirs was merged into. */
  folded: WorkFold[];
  /** What couldn't be refreshed. The rest was, and the next import tries again. */
  errors: string[];
}

type Sources = Pick<Capture, "writer" | "corpus" | "papers" | "readings" | "refreshZotero">;

async function refreshOnce({ writer, corpus, papers, readings, refreshZotero }: Sources): Promise<RefreshResult> {
  const folded: WorkFold[] = [];
  const errors: string[] = [];
  const step = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      errors.push(`${what}: ${(error as Error).message}`);
    }
  };
  const keep = (folds: WorkFold[]) => folded.push(...folds.map(({ work, into, title, quotes }) => ({ work, into, title, quotes })));
  // The mirror first: a fold waits for the mirror to have the item.
  if (refreshZotero) await step("Zotero mirror", async () => {
    const note = await refreshZotero();
    if (note) errors.push(note);
  });
  // Each feed apart from its folds: with the feed down, a match read from it earlier may only have been waiting for the mirror.
  if (corpus) {
    await step("corpus-mcp's books", async () => keep((await refreshCalibreBooks(writer(), corpus)).folded));
    await step("filed books", async () => keep(followCalibreMatches(writer())));
  }
  if (papers) await step("papers-mcp's items", () => refreshPaperItems(writer(), papers));
  if (readings) {
    await step("readings-mcp's items", () => refreshReadingItems(writer(), readings));
    await step("filed readings", async () => {
      keep(followReadingAliases(writer()));
      keep(followReadingMatches(writer()));
    });
  }
  return { folded, errors };
}

/**
 * One refresh at a time. Requests during a run share the one after it, since the run under way may have read the
 * feeds before what they're asking about was filed.
 */
export function workRefresher(sources: Sources): () => Promise<RefreshResult> {
  let running: Promise<RefreshResult> | undefined;
  let next: Promise<RefreshResult> | undefined;
  const start = (): Promise<RefreshResult> => (running = refreshOnce(sources).finally(() => { running = undefined; }));
  return () => {
    if (!running) return start();
    return (next ??= running.then(() => {
      next = undefined;
      return start();
    }));
  };
}
