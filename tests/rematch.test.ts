import { beforeEach, describe, expect, it } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { type DrupalSite, importWithSite } from "./seed.js";
import { holdingsCounts } from "../src/holdings.js";
import { runImport } from "../src/import.js";
import { followZoteroMerges, rematchWorks } from "../src/rematch.js";
import { searchQuotes } from "../src/queries.js";

const PRIMARY = "users/1";
const WORDS = "Everything worth saying has a long enough sentence";

const book = (title: string, date: string, lastName: string) => ({ itemType: "book", title, date, creators: [{ creatorType: "author", lastName, firstName: "A." }] });
function addItem(db: DB, key: string, data: Record<string, unknown>, deleted = 0) {
  db.prepare("INSERT OR REPLACE INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, ?, 1, ?, NULL, ?, ?)").run(PRIMARY, key, data.itemType, deleted, JSON.stringify(data));
}
const site = (title: string, authors = ["Morgan, Gareth"]): DrupalSite => ({
  concepts: [], relations: [], quotes: [],
  works: [{ nid: 5, title, type: "Book", year: null, isbn: null, url: null, citekey: null, authors, keywords: [], notes: `<span class="quote" title="x">"${WORDS}" (p. 1)</span>` }],
});

let db: DB;
const work = () => db.prepare("SELECT w.* FROM works w JOIN quotes q ON q.work_id = w.id LIMIT 1").get() as Record<string, unknown>;
const load = (title: string, authors?: string[]) => importWithSite(db, { drupal: site(title, authors), primary: PRIMARY, sources: [PRIMARY] });
const rematch = (dryRun = false) => rematchWorks(db, { primary: PRIMARY, dryRun });
const dump = () => JSON.stringify([db.prepare("SELECT * FROM works ORDER BY id").all(), db.prepare("SELECT id, work_id, updated_at FROM quotes ORDER BY id").all(),
  db.prepare("SELECT * FROM work_origins ORDER BY kind, ref").all(), db.prepare("SELECT COUNT(*) FROM history").pluck().get()]);

beforeEach(() => {
  db = openDb(":memory:");
  addItem(db, "SOMEBOOK", book("Something else entirely", "2000", "Nobody"));
});

describe("rematching works", () => {
  it("matches a work filed since, keeping the quote's id, recording the move, and keeping the old id resolvable", () => {
    load("Images of Organization");
    const { id: old } = work();
    const quote = db.prepare("SELECT id FROM quotes").pluck().get() as number;
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    const r = rematch();
    expect(r.changes).toEqual([{ work: old, title: "Images of Organization", from: "unmatched", to: "zotero IMAGES01", quotes: 1 }]);
    expect(work()).toMatchObject({ match: "zotero", zotero_key: "IMAGES01", title: "Images of organization" });
    expect(db.prepare("SELECT id FROM quotes").pluck().get()).toBe(quote);
    expect(db.prepare("SELECT COUNT(*) FROM works WHERE id = ?").pluck().get(old)).toBe(0);
    expect(db.prepare("SELECT kind, reason FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").get(quote)).toEqual({ kind: "work_matched", reason: "matched by rematch: unmatched became zotero IMAGES01" });
    expect(searchQuotes(db, { work: `quote:${old}` }).quotes.map((q) => q.id)).toContain(quote);
    expect(holdingsCounts(db).works.find((w) => w.match === "zotero" && w.work_id === work().id)).toMatchObject({ former_work_ids: [old] });
    expect(rematch().changes).toEqual([]);
  });

  it("settles an ambiguous work by the year once it has one, and by a merge without one", () => {
    addItem(db, "EDITION1", book("Images of organization", "1986", "Morgan"));
    addItem(db, "EDITION2", book("Images of organization", "2006", "Morgan"));
    load("Images of Organization");
    expect(work()).toMatchObject({ match: "ambiguous", year: null });
    expect(rematch().changes).toEqual([]);
    db.prepare("UPDATE works SET year = '2006' WHERE match = 'ambiguous'").run();
    expect(rematch().changes).toMatchObject([{ from: "ambiguous", to: "zotero EDITION2" }]);
    expect(work()).toMatchObject({ zotero_key: "EDITION2" });
  });

  it("settles an ambiguous work when duplicates are merged in Zotero", () => {
    addItem(db, "EDITION1", book("Images of organization", "1986", "Morgan"));
    addItem(db, "EDITION2", book("Images of organization", "2006", "Morgan"));
    load("Images of Organization");
    addItem(db, "EDITION1", book("Images of organization", "1986", "Morgan"), 1);
    expect(rematch().changes).toMatchObject([{ from: "ambiguous", to: "zotero EDITION2" }]);
  });

  it("matches & to and, with a different subtitle and HTML escapes", () => {
    addItem(db, "SHAME001", book("Shame and guilt: the masters of disguise", "1992", "Morgan"));
    load("Shame &amp; Guilt: Masters of Disguise");
    expect(work()).toMatchObject({ match: "zotero", zotero_key: "SHAME001" });
  });

  it("tells books with one title apart by the author, and prefers the full title to the year", () => {
    addItem(db, "OTHERONE", book("Images of organization", "2006", "Other"));
    addItem(db, "PLAIN001", book("Images of organization", "2006", "Morgan"));
    addItem(db, "EXEC0001", book("Images of organization: the executive edition", "1998", "Morgan"));
    load("Images of Organization: The Executive Edition");
    db.prepare("UPDATE works SET year = '2006'").run();
    expect(work()).toMatchObject({ zotero_key: "EXEC0001" });
  });

  it("updates an ambiguous work's candidates, and makes it unmatched when none are left", () => {
    addItem(db, "EDITION1", book("Images of organization", "1986", "Morgan"));
    addItem(db, "EDITION2", book("Images of organization", "2006", "Morgan"));
    load("Images of Organization");
    addItem(db, "EDITION3", book("Images of organization", "2010", "Morgan"));
    expect(rematch().changes).toEqual([]);
    expect(JSON.parse(work().candidates as string)).toHaveLength(3);
    for (const k of ["EDITION1", "EDITION2", "EDITION3"]) addItem(db, k, book("Images of organization", "1986", "Morgan"), 1);
    expect(rematch().changes).toMatchObject([{ from: "ambiguous", to: "unmatched" }]);
    expect(work()).toMatchObject({ match: "unmatched", candidates: null });
  });

  it("leaves a match alone while its item is there, whatever its title has become", () => {
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    load("Images of Organization");
    addItem(db, "IMAGES01", book("Renamed in Zotero", "1986", "Morgan"));
    addItem(db, "IMAGES02", book("Images of organization", "2006", "Morgan"));
    const before = dump();
    expect(rematch()).toMatchObject({ checked: 0, changes: [] });
    expect(dump()).toBe(before);
  });

  it("matches a work again when its item goes, to its merged twin or to nothing", () => {
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    load("Images of Organization");
    addItem(db, "IMAGES02", book("Images of organization", "1986", "Morgan"));
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"), 1);
    expect(rematch().changes).toMatchObject([{ from: "zotero IMAGES01", to: "zotero IMAGES02", quotes: 1 }]);
    addItem(db, "IMAGES02", book("Images of organization", "1986", "Morgan"), 1);
    expect(rematch().changes).toMatchObject([{ from: "zotero IMAGES02", to: "unmatched" }]);
    expect(work()).toMatchObject({ match: "unmatched", zotero_library: null, zotero_key: null, title: "Images of organization" });
  });

  it("follows a Zotero merge to the item kept, even when titles would leave it ambiguous", () => {
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    load("Images of Organization");
    const { id: old } = work();
    const quote = db.prepare("SELECT id FROM quotes").pluck().get() as number;
    // Three copies of one edition: by title alone, nothing settles which. The merge kept IMAGES03.
    addItem(db, "IMAGES02", book("Images of organization", "1986", "Morgan"));
    addItem(db, "IMAGES03", { ...book("Images of organization", "1986", "Morgan"), relations: { "dc:replaces": ["http://zotero.org/users/1/items/IMAGES01", "http://zotero.org/users/2/items/IMAGES02"] } });
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"), 1);
    const moves = followZoteroMerges(db, { primary: PRIMARY });
    expect(moves).toMatchObject([{ work: old, from: "zotero IMAGES01", to: "zotero IMAGES03", quotes: 1 }]);
    expect(work()).toMatchObject({ match: "zotero", zotero_key: "IMAGES03" });
    expect(db.prepare("SELECT reason FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").pluck().get(quote)).toBe("Zotero merged IMAGES01 into IMAGES03");
    expect(searchQuotes(db, { work: `quote:${old}` }).quotes.map((q) => q.id)).toContain(quote);
    expect(followZoteroMerges(db, { primary: PRIMARY })).toEqual([]);
  });

  it("follows a merge on import, before counting the works", () => {
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    load("Images of Organization");
    const { id: old } = work();
    addItem(db, "IMAGES03", { ...book("Images of organization", "1986", "Morgan"), relations: { "dc:replaces": ["http://zotero.org/users/1/items/IMAGES01"] } });
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"), 1);
    const stats = runImport(db, { primary: PRIMARY, sources: [PRIMARY] });
    expect(stats.merged).toMatchObject([{ work: old, from: "zotero IMAGES01", to: "zotero IMAGES03", quotes: 1 }]);
    expect(stats.works).toEqual({ zotero: 1 });
    expect(work()).toMatchObject({ zotero_key: "IMAGES03" });
  });

  it("folds in a work whose quotes already went to the item kept, so its old id names that work", () => {
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    load("Images of Organization");
    const { id: old } = work();
    addItem(db, "IMAGES03", { ...book("Images of organization", "1986", "Morgan"), relations: { "dc:replaces": ["http://zotero.org/users/1/items/IMAGES01"] } });
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"), 1);
    // As a re-imported note would: the quote is on the kept item's work already, and the old work is empty.
    const kept = db.prepare(`INSERT INTO works (title, authors, zotero_library, zotero_key, match, created_at, updated_at)
      VALUES ('Images of organization', '[]', ?, 'IMAGES03', 'zotero', 'x', 'x') RETURNING id`).pluck().get(PRIMARY) as number;
    db.prepare("UPDATE quotes SET work_id = ?").run(kept);
    expect(followZoteroMerges(db, { primary: PRIMARY })).toMatchObject([{ work: old, into: kept, quotes: 0 }]);
    expect(db.prepare("SELECT COUNT(*) FROM works WHERE id = ?").pluck().get(old)).toBe(0);
    expect(searchQuotes(db, { work: `quote:${old}` }).total).toBe(1);
  });

  it("follows merges in turn to the item still there, and leaves a plain deletion to the title rules", () => {
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    load("Images of Organization");
    // IMAGES01 went into IMAGES02, which went into IMAGES03 later; a replaces given as one string is read too.
    addItem(db, "IMAGES02", { ...book("Images of organization", "1986", "Morgan"), relations: { "dc:replaces": "http://zotero.org/users/1/items/IMAGES01" } }, 1);
    addItem(db, "IMAGES03", { ...book("Images of organization", "1986", "Morgan"), relations: { "dc:replaces": ["http://zotero.org/users/1/items/IMAGES02"] } });
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"), 1);
    expect(rematch().changes).toMatchObject([{ from: "zotero IMAGES01", to: "zotero IMAGES03" }]);
    // Deleted, not merged: nothing names it, so the merge step leaves it and rematch's title rules decide.
    addItem(db, "IMAGES03", book("Images of organization", "1986", "Morgan"), 1);
    expect(followZoteroMerges(db, { primary: PRIMARY })).toEqual([]);
    expect(rematch().changes).toMatchObject([{ from: "zotero IMAGES03", to: "unmatched" }]);
  });

  it("matches a work again when its item goes from a secondary library", () => {
    const GROUP = "groups/2";
    db.prepare("INSERT INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, 'GROUP001', 1, 'book', NULL, 0, ?)").run(GROUP, JSON.stringify(book("In a group", "2001", "Morgan")));
    db.prepare("INSERT INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, 'NOTE0001', 1, 'note', 'GROUP001', 0, ?)")
      .run(GROUP, JSON.stringify({ itemType: "note", parentItem: "GROUP001", note: `<p><span class="quote" title="x">"${WORDS}" (p. 1)</span></p>`, tags: [] }));
    runImport(db, { primary: PRIMARY, sources: [PRIMARY, GROUP] });
    expect(work()).toMatchObject({ zotero_library: GROUP, zotero_key: "GROUP001" });
    expect(rematch()).toMatchObject({ checked: 0, updated: false });
    db.prepare("UPDATE zotero_items SET deleted = 1 WHERE key = 'GROUP001'").run();
    expect(rematch().changes).toMatchObject([{ from: "zotero GROUP001", to: "unmatched", quotes: 1 }]);
    expect(work()).toMatchObject({ match: "unmatched", zotero_library: null, zotero_key: null });
  });

  it("says it wrote something when only an ambiguous work's candidates changed, and not when nothing did", () => {
    addItem(db, "EDITION1", book("Images of organization", "1986", "Morgan"));
    addItem(db, "EDITION2", book("Images of organization", "2006", "Morgan"));
    load("Images of Organization");
    expect(rematch()).toMatchObject({ changes: [], updated: false });
    addItem(db, "EDITION3", book("Images of organization", "2010", "Morgan"));
    expect(rematch()).toMatchObject({ changes: [], updated: true });
    expect(rematch()).toMatchObject({ changes: [], updated: false });
  });

  it("doesn't take an item the mirror has never seen for a deleted one", () => {
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    load("Images of Organization");
    db.prepare("DELETE FROM zotero_items WHERE key = 'IMAGES01'").run();
    expect(rematch()).toMatchObject({ checked: 0, changes: [] });
  });

  it("stops on an empty mirror, which would read as everything gone", () => {
    load("Images of Organization");
    db.prepare("DELETE FROM zotero_items").run();
    expect(() => rematch()).toThrow(/no items for users\/1/);
  });

  it("reports a match with no author in common, or no authors, and matches it anyway", () => {
    addItem(db, "SAMENAME", book("Leadership", "1978", "Burns"));
    load("Other Name", ["Giuliani, Rudolph"]);
    db.prepare("UPDATE works SET title = 'Leadership' WHERE match = 'unmatched'").run();
    expect(rematch().authorMismatches).toEqual([{ title: "Leadership", authors: ["Giuliani, Rudolph"], zotero: "SAMENAME", creators: ["Burns, A."] }]);
    expect(work()).toMatchObject({ zotero_key: "SAMENAME" });
  });

  it("reports the same in a dry run, and saves nothing", () => {
    load("Images of Organization");
    addItem(db, "IMAGES01", book("Images of organization", "1986", "Morgan"));
    const before = dump();
    const r = rematch(true);
    expect(r.changes).toMatchObject([{ from: "unmatched", to: "zotero IMAGES01" }]);
    expect(r.works).toEqual({ zotero: 1 });
    expect(dump()).toBe(before);
  });
});
