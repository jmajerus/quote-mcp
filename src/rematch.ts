import type { DB } from "./db.js";
import { now } from "./db.js";
import { creators, workMatcher } from "./import.js";
import { shareAuthor } from "./text.js";

/**
 * Matches works to Zotero from what the store holds, without reading any source again: every work not matched yet, and
 * any whose Zotero item has gone (merged into another, or deleted), in whichever library it was. A match whose item is still there stands. The rules
 * are the import's (workMatcher): short title, then shared author, full title, and year.
 *
 * Moving a work moves its quotes, keeping their ids and history, with a history entry for each. Its old id stays an
 * origin of the new work, so a key made from it (holdings-mcp's quote:<id>) still resolves.
 *
 * An item merged into another in Zotero is followed first: the item kept names the ones it replaced (its relations'
 * dc:replaces), so a work whose item went that way moves to the item kept, whichever of the duplicates that was.
 */

interface Row { id: number; title: string; authors: string; year: string | null; match: string; zotero_key: string | null; candidates: string | null; quotes: number }

export interface WorkChange { work: number; title: string; from: string; to: string; quotes: number }
export interface AuthorMismatch { title: string; authors: string[]; zotero: string; creators: string[] }
export interface RematchResult {
  checked: number;
  changes: WorkChange[];
  /** Whether anything was written, which is more than `changes`: an ambiguous work can gain a candidate and stay ambiguous. */
  updated: boolean;
  authorMismatches: AuthorMismatch[];
  works: Record<string, number>;
}

export interface MergeMove { work: number; title: string; from: string; to: string; into: number; quotes: number }

const ROLLBACK = new Error("dry run");
const ITEM_URI = /\/((?:users|groups)\/\d+)\/items\/([A-Z0-9]{8})$/;

type ZoteroWork = ReturnType<typeof workMatcher>["zoteroWork"];

/**
 * Moves each work whose Zotero item was merged away to the item Zotero kept, found by the dc:replaces the kept item
 * records (followed through later merges, to an item still there). A work with no quotes left (an import that re-read
 * a moved note has taken them already) is folded in too, so its old id names the work kept. A work whose item was
 * deleted outright is left for rematch's title rules. The caller holds the transaction.
 */
export function followMerges(db: DB, zoteroWork: () => ZoteroWork, o: { stamp: string; actor: string }): MergeMove[] {
  const gone = db.prepare(`SELECT w.id, w.title, w.zotero_library AS library, w.zotero_key AS key, (SELECT COUNT(*) FROM quotes WHERE work_id = w.id) AS quotes
    FROM works w JOIN zotero_items z ON z.library = w.zotero_library AND z.key = w.zotero_key AND z.deleted = 1
    WHERE w.match = 'zotero' ORDER BY w.id`).all() as { id: number; title: string; library: string; key: string; quotes: number }[];
  if (!gone.length) return [];
  // Which item replaced which, in each library a gone work is in: only items that record a merge are read.
  const replacedBy = new Map<string, string>();
  for (const library of new Set(gone.map((g) => g.library))) {
    const rows = db.prepare(`SELECT key, json_extract(data, '$.relations."dc:replaces"') AS replaces FROM zotero_items
      WHERE library = ? AND json_extract(data, '$.relations."dc:replaces"') IS NOT NULL`).all(library) as { key: string; replaces: string }[];
    for (const r of rows) {
      let list: unknown;
      try { list = JSON.parse(r.replaces); } catch { list = r.replaces; }
      for (const uri of Array.isArray(list) ? list : [list]) {
        const m = typeof uri === "string" ? ITEM_URI.exec(uri) : null;
        if (m && m[1] === library) replacedBy.set(`${library}:${m[2]}`, r.key);
      }
    }
  }
  const item = db.prepare("SELECT deleted, data FROM zotero_items WHERE library = ? AND key = ?");
  const moves: MergeMove[] = [];
  for (const g of gone) {
    let key = g.key;
    let kept: { deleted: number; data: string } | undefined;
    for (let step = 0; step < 10; step++) {
      const next = replacedBy.get(`${g.library}:${key}`);
      if (!next || next === key) break;
      key = next;
      kept = item.get(g.library, key) as { deleted: number; data: string } | undefined;
      if (!kept || !kept.deleted) break;
    }
    if (!kept || kept.deleted || key === g.key) continue;
    const into = zoteroWork()(g.library, key, JSON.parse(kept.data));
    const from = `zotero ${g.key}`, to = `zotero ${key}`;
    absorbWork(db, g.id, into, { ...o, was: from, is: to, reason: `Zotero merged ${g.key} into ${key}` });
    moves.push({ work: g.id, title: g.title, from, to, into, quotes: g.quotes });
  }
  return moves;
}

/** Moves each work whose Zotero item was merged into another to the item kept (see followMerges), as the import does. */
export function followZoteroMerges(db: DB, { primary, actor = "import" }: { primary: string; actor?: string }): MergeMove[] {
  const stamp = now();
  let matcher: ZoteroWork | undefined;
  let moves: MergeMove[] = [];
  transact(db, false, () => { moves = followMerges(db, () => (matcher ??= workMatcher(db, primary, stamp).zoteroWork), { stamp, actor }); });
  return moves;
}

/**
 * Moves every quote of work `from` to work `into`, keeping their ids and history, with a work_matched entry for each,
 * and removes `from`. Its origins go with its quotes (a Calibre book's UUID now finds `into`), and its old id becomes
 * an origin of `into`, so quote:<from> (holdings-mcp's key, a draft's provenance) still resolves. Returns how many
 * quotes moved. The caller holds the transaction.
 */
export function absorbWork(db: DB, from: number, into: number, o: { stamp: string; actor: string; was: string; is: string; reason: string }): number {
  if (from === into) return 0;
  const history = db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'work_matched', ?, ?, ?, ?)");
  const moveQuote = db.prepare("UPDATE quotes SET work_id = ?, updated_at = ?, updated_by = ? WHERE id = ?");
  const quotes = db.prepare("SELECT id FROM quotes WHERE work_id = ?").pluck().all(from) as number[];
  for (const q of quotes) {
    moveQuote.run(into, o.stamp, o.actor, q);
    history.run(q, o.stamp, JSON.stringify({ work: from, match: o.was }), JSON.stringify({ work: into, match: o.is }), o.actor, o.reason);
  }
  db.prepare("UPDATE work_origins SET work_id = ? WHERE work_id = ?").run(into, from);
  db.prepare(`INSERT INTO work_origins (kind, ref, work_id) VALUES ('work', ?, ?) ON CONFLICT (kind, ref) DO UPDATE SET work_id = excluded.work_id`).run(String(from), into);
  db.prepare("DELETE FROM works WHERE id = ?").run(from);
  return quotes.length;
}

/** Runs `work` in a transaction, and with dryRun puts everything back afterwards. */
function transact(db: DB, dryRun: boolean | undefined, work: () => void): void {
  try {
    db.transaction(() => {
      work();
      if (dryRun) throw ROLLBACK;
    }).immediate();
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
}

export function rematchWorks(db: DB, { primary, dryRun, actor = "rematch" }: { primary: string; dryRun?: boolean; actor?: string }): RematchResult {
  const result: RematchResult = { checked: 0, changes: [], updated: false, authorMismatches: [], works: {} };
  const stamp = now();
  transact(db, dryRun, () => {
    const { primaryByKey, candidates, zoteroWork } = workMatcher(db, primary, stamp);
    // An empty mirror would read as every item gone, so it stops here.
    if (!primaryByKey.size) throw new Error(`The Zotero mirror has no items for ${primary}, so there's nothing to match against. Run an import first.`);
    // Merges first: a work whose item Zotero merged away goes to the item kept, not to a match by title.
    for (const m of followMerges(db, () => zoteroWork, { stamp, actor })) {
      result.updated = true;
      result.changes.push({ work: m.work, title: m.title, from: m.from, to: m.to, quotes: m.quotes });
    }
    // Gone means the mirror says so, in the work's own library: an item it has never seen isn't taken for a deleted one. A work
    // with no quotes is nothing to anyone, so it's left.
    const rows = db.prepare(`SELECT w.id, w.title, w.authors, w.year, w.match, w.zotero_key, w.candidates, (SELECT COUNT(*) FROM quotes WHERE work_id = w.id) AS quotes
      FROM works w WHERE EXISTS (SELECT 1 FROM quotes WHERE work_id = w.id)
        AND (w.match != 'zotero' OR EXISTS (SELECT 1 FROM zotero_items z WHERE z.library = w.zotero_library AND z.key = w.zotero_key AND z.deleted = 1))
      ORDER BY w.id`).all() as Row[];
    for (const w of rows) {
      result.checked++;
      const was = w.match === "zotero" ? `zotero ${w.zotero_key}` : w.match;
      const authors = JSON.parse(w.authors) as string[];
      const hits = candidates(w.title, w.year, authors);
      let is: string;
      if (hits.length === 1) {
        const { key, data } = hits[0];
        is = `zotero ${key}`;
        const made = creators(data);
        if (authors.length && !shareAuthor(authors, made)) result.authorMismatches.push({ title: w.title, authors, zotero: key, creators: made });
        const id = zoteroWork(primary, key, data);
        absorbWork(db, w.id, id, { stamp, actor, was, is, reason: `matched by rematch: ${was} became ${is}` });
      } else {
        is = hits.length ? "ambiguous" : "unmatched";
        const list = hits.length ? JSON.stringify(hits.map((h) => h.key)) : null;
        if (is === was && list === w.candidates) continue;
        db.prepare("UPDATE works SET match = ?, candidates = ?, zotero_library = NULL, zotero_key = NULL, updated_at = ? WHERE id = ?").run(is, list, stamp, w.id);
      }
      result.updated = true;
      if (is !== was) result.changes.push({ work: w.id, title: w.title, from: was, to: is, quotes: w.quotes });
    }
    for (const r of db.prepare("SELECT match, COUNT(*) AS n FROM works w WHERE EXISTS (SELECT 1 FROM quotes WHERE work_id = w.id) GROUP BY match").all() as { match: string; n: number }[]) {
      result.works[r.match] = r.n;
    }
  });
  return result;
}
