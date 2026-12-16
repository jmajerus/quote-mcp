import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { type DB, SCHEMA_VERSION, openDb, openExisting } from "../src/db.js";
import { type DrupalSite, importWithSite } from "./seed.js";
import { exportAll } from "../src/export.js";
import { holdingsCounts } from "../src/holdings.js";
import { searchQuotes } from "../src/queries.js";
import { editQuote } from "../src/edits.js";
import { runImport } from "../src/import.js";
import { fullTitle, normalizedTitle, shareAuthor } from "../src/text.js";

const PRIMARY = "users/1";
const GROUP = "groups/2";

function site(): DrupalSite {
  return {
    concepts: [
      { kid: 1, word: "power", altLabels: ["authority"], definition: "possession of controlling influence", closeMatch: "http://wordnet/power" },
      { kid: 2, word: "job loss", altLabels: [], definition: null, closeMatch: null },
      { kid: 3, word: "fear", altLabels: [], definition: null, closeMatch: null },
    ],
    relations: [{ from: "job loss", to: "fear", type: "R" }, { from: "power", to: "fear", type: "N" }],
    works: [
      {
        nid: 10, title: "Victory Secrets of Attila the Hun", type: "Book", year: "1993", isbn: null, url: null, citekey: "Roberts1993", authors: ["Roberts, Wess"], keywords: ["power"],
        notes: `<span class="quote" title="power">\n"An organization's worst enemies are seldom external." (p. 44)\n</span>\n\n<span class="quote" title="job loss">\n"They are quick to find a <span class="kwic" title="job loss">scapegoat</span> when they make even a minor mistake."\n</span>`,
      },
      {
        nid: 11, title: "Building Community: The Human Side of Work", type: "Book", year: "1996", isbn: "0-07-912345-6", url: null, citekey: "Manning1996", authors: ["Manning, George"], keywords: [],
        notes: `<span class="quote" title="dignity">\n"What is consistent is that all people are treated with respect and dignity."\n</span>\nSee also [bib]Kantrow1988[/bib]`,
      },
      { nid: 12, title: "No quotes here", type: "Book", year: null, isbn: null, url: null, citekey: null, authors: [], keywords: [], notes: "" },
    ],
    quotes: [
      { nid: 50, title: "Comfort", body: `"I've come to feel that nothing which <span class="kwic" title="fear">gives comfort</span> should ever be despised."`, author: "Peter Barton", citation: "Not Fade Away" },
      { nid: 51, title: "Any kindness", body: "I expect to pass through this world but once.", author: null, citation: null },
    ],
  };
}

function addItem(db: DB, library: string, key: string, data: Record<string, unknown>, version = 1) {
  db.prepare("INSERT OR REPLACE INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, ?, ?, ?, ?, 0, ?)")
    .run(library, key, version, data.itemType, (data.parentItem as string) ?? null, JSON.stringify(data));
}

const book = (title: string, date: string, lastName: string) => ({ itemType: "book", title, date, creators: [{ creatorType: "author", lastName, firstName: "A." }] });
const note = (parentItem: string, html: string, tags: string[] = []) => ({ itemType: "note", parentItem, note: html, tags: tags.map((tag) => ({ tag })) });

let db: DB;
const opts = (more: Partial<Parameters<typeof importWithSite>[1]> = {}) => ({ drupal: site(), primary: PRIMARY, sources: [PRIMARY, GROUP], dictionary: new Set(["an"]), ...more });
const quoteLike = (fragment: string) => db.prepare("SELECT * FROM quotes WHERE text LIKE ?").get(`%${fragment}%`) as Record<string, unknown>;
const tagsOf = (id: unknown) => db.prepare("SELECT t.tag, t.origin, c.slug FROM quote_tags t LEFT JOIN concepts c ON c.id = t.concept_id WHERE quote_id = ? ORDER BY tag").all(id);

beforeEach(() => {
  db = openDb(":memory:");
  addItem(db, PRIMARY, "ATTILA01", book("Victory secrets of Attila the Hun", "1993", "Roberts"));
  addItem(db, PRIMARY, "NOTE0001", note("ATTILA01", `<p><span class="quote" title="power"> "An organization's worst enemies are seldom external." (p. 44) </span></p>`, ["power", "politics"]));
  addItem(db, PRIMARY, "NOTE0002", note("ATTILA01", `<p>Standard historical account. [VERIFY: confirm publisher details.]</p>`));
  addItem(db, GROUP, "ATTILA99", book("Victory Secrets of Attila the Hun", "1993", "Roberts"));
  addItem(db, GROUP, "NOTE0099", note("ATTILA99", `<p><span class="quote" title="power"> "An organization's worst enemies are seldom external." (p. 44) </span></p>`));
});

describe("import", () => {
  it("keeps an old-site quote's commentary through an import", () => {
    importWithSite(db, opts());
    expect(quoteLike("respect and dignity").comment).toBe("See also [bib]Kantrow1988[/bib]");
  });

  it("merges the same quote from Zotero notes into one quote with every origin and tag", () => {
    const s = importWithSite(db, opts());
    const quote = quoteLike("worst enemies");
    expect(db.prepare("SELECT COUNT(*) FROM quotes WHERE text LIKE '%worst enemies%'").pluck().get()).toBe(1);
    expect(db.prepare("SELECT kind || ' ' || ref FROM quote_origins WHERE quote_id = ? ORDER BY kind, ref").pluck().all(quote.id))
      .toEqual(["drupal 10#1", `zotero-note ${GROUP}:NOTE0099`, `zotero-note ${PRIMARY}:NOTE0001`]);
    expect(tagsOf(quote.id)).toEqual([{ tag: "politics", origin: "note", slug: null }, { tag: "power", origin: "span", slug: "power" }]);
    expect(s.quotes).toMatchObject({ added: 0, merged: 2 });
    expect(quoteLike("pass through this world")).toMatchObject({ status: "transcribed", attribution: null });
    expect(s.skipped).toMatchObject({ "zotero note: other": 1 });
  });

  it("imports standalone quotes with their attribution, and resolves tags by alternative label", () => {
    addItem(db, PRIMARY, "NOTE0003", note("ATTILA01", `<p>"Power is the ability to act." (p. 9)</p>`, ["Authority"]));
    const s = importWithSite(db, opts());
    expect(quoteLike("gives comfort")).toMatchObject({ work_id: null, attribution: "Peter Barton, Not Fade Away" });
    expect(tagsOf(quoteLike("ability to act").id)).toEqual([{ tag: "Authority", origin: "note", slug: "power" }]);
    expect(s.unresolvedTags).toEqual([["dignity", 1], ["politics", 1]]);
  });

  it("changes nothing when run again", () => {
    importWithSite(db, opts());
    const before = JSON.stringify(exportAll(db).quotes);
    const s = importWithSite(db, opts());
    expect(s.quotes).toEqual({ added: 0, updated: 0, merged: 0, unchanged: 2, keptEdited: 0 });
    expect(JSON.stringify(exportAll(db).quotes)).toBe(before);
  });

  it("follows a correction to a work's Zotero item, whether or not it has quote notes", () => {
    addItem(db, PRIMARY, "BUILD001", { ...book("Building community", "1996", "Maning"), ISBN: "1" });
    importWithSite(db, opts());
    const work = () => db.prepare("SELECT id, title, authors, year, isbn, updated_at FROM works WHERE zotero_key = 'BUILD001'").get() as { id: number; updated_at: string };
    const was = work();
    expect(was).toMatchObject({ authors: '["Maning, A."]' });
    expect(importWithSite(db, opts()).corrected).toEqual([]);
    expect(work()).toEqual(was);

    addItem(db, PRIMARY, "BUILD001", { ...book("Building community", "1997", "Manning"), ISBN: "1" }, 2);
    addItem(db, PRIMARY, "ATTILA01", book("Victory secrets of Attila", "1993", "Roberts"), 2);
    const corrected = importWithSite(db, opts()).corrected;
    expect(corrected).toContainEqual({ work: was.id, title: "Building community", changed: ["authors", "year"] });
    expect(corrected).toContainEqual(expect.objectContaining({ title: "Victory secrets of Attila", changed: ["title"] }));
    expect(work()).toMatchObject({ id: was.id, authors: '["Manning, A."]', year: "1997", isbn: "1" });

    // An item in the bin says nothing.
    addItem(db, PRIMARY, "BUILD001", book("Binned", "1997", "Manning"), 3);
    db.prepare("UPDATE zotero_items SET deleted = 1 WHERE key = 'BUILD001'").run();
    expect(importWithSite(db, opts()).corrected).toEqual([]);
  });

  it("re-imports a changed note, but leaves a quote a person edited alone", () => {
    importWithSite(db, opts());
    addItem(db, PRIMARY, "NOTE0003", note("ATTILA01", `<p>"Leaders must earn trust." (p. 12)</p>`));
    importWithSite(db, opts());
    addItem(db, PRIMARY, "NOTE0003", note("ATTILA01", `<p>"Leaders must earn trust daily." (p. 12)</p>`), 2);
    expect(importWithSite(db, opts()).quotes.updated).toBe(1);
    expect(quoteLike("trust daily")).toBeTruthy();

    db.prepare("UPDATE quotes SET text = 'Leaders must earn trust, daily.', edited = 1 WHERE text LIKE '%trust daily%'").run();
    addItem(db, PRIMARY, "NOTE0003", note("ATTILA01", `<p>"Leaders must earn trust every day." (p. 12)</p>`), 3);
    expect(importWithSite(db, opts()).quotes.keptEdited).toBe(1);
    const kept = quoteLike("trust, daily");
    expect(kept).toBeTruthy();
    expect(db.prepare("SELECT kind FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").pluck().get(kept.id)).toBe("source_changed");
  });

  it("tells editions apart by the full title when the short title repeats", () => {
    addItem(db, PRIMARY, "IMAGES86", book("Images of organization", "1986", "Morgan"));
    addItem(db, PRIMARY, "IMAGES98", book("Images of organization: the executive edition", "1998", "Morgan"));
    const s = site();
    s.works.push(
      { nid: 20, title: "Images of Organization: The Executive Edition", type: "Book", year: null, isbn: null, url: null, citekey: null, authors: [], keywords: [],
        notes: `<span class="quote" title="power">"The groupthink phenomenon has been reproduced in thousands of situations." (p. 186)</span>` },
      { nid: 21, title: "Images of Organization", type: "Book", year: null, isbn: null, url: null, citekey: null, authors: [], keywords: [],
        notes: `<span class="quote" title="power">"We should be alert to the bureaucratic form of organization." (p. 209)</span>` },
    );
    importWithSite(db, opts({ drupal: s }));
    expect(db.prepare("SELECT zotero_key FROM works WHERE id = ?").pluck().get(quoteLike("groupthink").work_id)).toBe("IMAGES98");
    expect(db.prepare("SELECT zotero_key FROM works WHERE id = ?").pluck().get(quoteLike("bureaucratic").work_id)).toBe("IMAGES86");
  });

  describe("comparing titles and authors", () => {
    it("treats & and and alike, however it's written", () => {
      for (const t of ["Shame & Guilt", "Shame &amp; Guilt", "Shame and Guilt", "SHAME AND GUILT: x"]) expect(normalizedTitle(t)).toBe("shame and guilt");
      expect(fullTitle("Shame & Guilt: x")).toBe(fullTitle("shame and guilt x"));
      expect(normalizedTitle("Previews &#38; Premises &#x26; More")).toBe("previews and premises and more");
      expect(normalizedTitle("Work &bogus; x &#99999999; y")).toBe("work and bogus x y");
      expect(normalizedTitle("Caf&eacute; &ldquo;Life&rdquo;")).toBe("cafe life");
      expect(normalizedTitle("Work &ndash; why")).toBe("work");
      expect(normalizedTitle("AT&T and Me")).toBe("at and t and me");
      expect(shareAuthor(["O&#039;Neil, Judy"], ["O'Neil, Judy"])).toBe(true);
    });

    it("leaves off a subtitle however it's set off, but not at an abbreviation", () => {
      for (const t of ["Work: why", "Work? Why", "Work! Why", "Work - why", "Work – why", "Work — why", "Work—why", "Work. Why"]) expect(normalizedTitle(t)).toBe("work");
      expect(normalizedTitle("Dr. Spock: a life")).toBe("dr spock");
      expect(normalizedTitle("U.S. Labor History")).toBe("u s labor history");
      expect(normalizedTitle("Work-Life Balance")).toBe("work life balance");
    });

    it("drops a leading article even after a quotation mark, and keeps a title that's all subtitle", () => {
      expect(normalizedTitle("\u201cThe Fear of Work\u201d")).toBe("fear of work");
      expect(normalizedTitle("?: Why")).toBe("why");
    });

    it("leaves off what booksellers add at a title's end, but not a parenthetical inside it", () => {
      expect(normalizedTitle("Anna Karenina (Signet Classics)")).toBe("anna karenina");
      expect(normalizedTitle("Othello (Signet Classic Shakespeare)")).toBe("othello");
      expect(normalizedTitle("Developing People (2nd Edition) (Series)")).toBe("developing people");
      expect(normalizedTitle("Work (2nd Edition): Why")).toBe("work");
      expect(normalizedTitle("Work (Series: Vol. 1)")).toBe("work");
      expect(normalizedTitle("Gulag: An Experiment (P.S.)")).toBe("gulag");
      expect(normalizedTitle("Work (and Play) Today")).toBe("work and play today");
      expect(normalizedTitle("(Untitled)")).toBe("untitled");
    });

    it("keeps editions distinct in the full title, which narrows repeated titles", () => {
      expect(fullTitle("Work (2nd Edition)")).not.toBe(fullTitle("Work (3rd Edition)"));
    });

    it("reads a catalogue's trailing article as a leading one", () => {
      for (const t of ["One Who Is Not Busy, The: Connecting", "The One Who Is Not Busy: Connecting", "One Who Is Not Busy, The"]) expect(normalizedTitle(t)).toBe("one who is not busy");
      expect(fullTitle("One Who Is Not Busy, The: Connecting")).toBe(fullTitle("The One Who Is Not Busy: Connecting"));
      expect(normalizedTitle("Art of War, An: Notes")).toBe("art of war");
      expect(normalizedTitle("Bread, A Memoir")).toBe("bread a memoir");
      expect(normalizedTitle("Love, The Way We Live")).toBe("love the way we live");
    });

    it("compares authors by surname, in either order of name", () => {
      expect(shareAuthor(["Morgan, Gareth"], ["Gareth Morgan"])).toBe(true);
      expect(shareAuthor(["Morgan, G."], ["Other, A.", "Morgan, Gareth"])).toBe(true);
      expect(shareAuthor(["Morgan, Gareth"], ["Burns, James"])).toBe(false);
      expect(shareAuthor([], ["Burns, James"])).toBe(false);
    });
  });

  it("imports a note with several passages as one quote each, with the note's tags", () => {
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", `<p><span class="quote" title="power">"The first passage of this note is here." (p. 224)<br />"The second passage of this note is here." (p. 225)</span></p>`, ["power"]));
    importWithSite(db, opts());
    const [a, b] = [quoteLike("first passage of this"), quoteLike("second passage of this")];
    expect([a.locator, b.locator]).toEqual(["224", "225"]);
    expect(b.work_id).toBe(a.work_id);
    expect(tagsOf(b.id)).toEqual(tagsOf(a.id));
    expect(db.prepare("SELECT ref FROM quote_origins WHERE quote_id = ?").pluck().get(b.id)).toBe(`${PRIMARY}:NOTE0004#2`);
    expect(importWithSite(db, opts()).quotes.added).toBe(0);
  });

  it("keeps and flags a passage its note no longer holds, once, for a person to decide", () => {
    const two = `<p><span class="quote" title="power">"The first passage of this note is here." (p. 224)<br />"The second passage of this note is here." (p. 225)</span></p>`;
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", two, ["power"]));
    importWithSite(db, opts());
    const second = quoteLike("second passage of this");
    const one = `<p><span class="quote" title="power">"The first passage of this note is here." (p. 224)</span></p>`;
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", one, ["power"]), 2);
    importWithSite(db, opts());
    expect(quoteLike("first passage of this").locator).toBe("224");
    expect(JSON.parse(quoteLike("second passage of this").flags as string)).toContain("passage_gone");
    const gone = () => db.prepare("SELECT reason FROM history WHERE quote_id = ? AND kind = 'source_changed'").pluck().all(second.id);
    expect(gone()).toEqual([`zotero-note ${PRIMARY}:NOTE0004#2 no longer holds this passage; the quote was left for a person`]);
    importWithSite(db, opts());
    expect(gone()).toHaveLength(1);
    expect(JSON.parse(quoteLike("second passage of this").flags as string)).toContain("passage_gone");
  });

  it("flags the later passages when a note stops being a quote", () => {
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", `<p>"The first passage of this note is here." (p. 224)</p><p>"The second passage of this note is here." (p. 225)</p>`));
    importWithSite(db, opts());
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", "<p>Nothing quoted here now.</p>"), 2);
    importWithSite(db, opts());
    expect(JSON.parse(quoteLike("second passage of this").flags as string)).toContain("passage_gone");
  });

  it("doesn't divide a note already imported and unchanged, which is the repair's to do (#670, #833)", () => {
    const two = `<p><span class="quote" title="power">"The first passage of this note is here." (p. 224)<br />"The second passage of this note is here." (p. 225)</span></p>`;
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", two));
    importWithSite(db, opts());
    db.prepare("DELETE FROM quote_origins WHERE ref = ?").run(`${PRIMARY}:NOTE0004#2`);
    db.prepare("DELETE FROM quotes WHERE text LIKE '%second passage of this%'").run();
    const count = () => db.prepare("SELECT COUNT(*) FROM quotes").pluck().get();
    const before = count();
    importWithSite(db, opts());
    expect(count()).toBe(before);
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", two.replace("(p. 225)", "(p. 226)")), 2);
    importWithSite(db, opts());
    expect(quoteLike("second passage of this").locator).toBe("226");
  });

  it("tags each span's quote with its own concepts, not the note's other span's (#353)", () => {
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", `<p><span class="quote" title="power"> "The first span's quote is right here." </span> <span class="quote" title="fear"> "The second span's quote is here." (p. 15) </span></p>`, ["power", "fear", "shared"]));
    importWithSite(db, opts());
    const tags = (fragment: string) => tagsOf(quoteLike(fragment).id).map((t) => (t as { tag: string }).tag);
    expect(tags("first span's")).toEqual(["power", "shared"]);
    expect(tags("second span's")).toEqual(["fear", "shared"]);
    expect(quoteLike("first span's").locator).toBeNull();
    expect(quoteLike("second span's").locator).toBe("15");
  });

  describe("a note that takes its quote to another work", () => {
    const WORDS = "Patience is a form of wisdom that takes its own time";
    const SPAN = `<p><span class="quote" title="power">"${WORDS}" (p. 9)</span></p>`;
    /** A work of its own from the old site, whose quote is also in a Zotero note on an item that doesn't match it by title. */
    const start = () => {
      const s = site();
      s.works.push({ nid: 30, title: "Full Catastrophe", type: "Book", year: null, isbn: null, url: null, citekey: null, authors: [], keywords: [], notes: SPAN });
      addItem(db, PRIMARY, "SURVIVOR", book("Another title", "1990", "Kabat-Zinn"));
      addItem(db, PRIMARY, "NOTE0030", note("SURVIVOR", SPAN), 1);
      const o = opts({ drupal: s });
      importWithSite(db, o);
      return { o, old: quoteLike("Patience").work_id as number };
    };

    it("records the move, and keeps the old id resolving when the note changes", () => {
      const { o, old } = start();
      const id = quoteLike("Patience").id;
      addItem(db, PRIMARY, "NOTE0030", note("SURVIVOR", SPAN.replace("(p. 9)", "(p. 10)")), 2);
      const s = importWithSite(db, o);
      const into = quoteLike("Patience").work_id as number;
      expect(into).not.toBe(old);
      expect(s.absorbed).toEqual([{ from: old, into, title: "Full Catastrophe" }]);
      expect(db.prepare("SELECT COUNT(*) FROM works WHERE id = ?").pluck().get(old)).toBe(0);
      expect(holdingsCounts(db).works.find((w) => w.work_id === into)).toMatchObject({ former_work_ids: [old] });
      expect(searchQuotes(db, { work: `quote:${old}` }).quotes.map((q) => q.id)).toContain(id);
      expect(db.prepare("SELECT reason FROM history WHERE quote_id = ? AND kind = 'work_matched'").pluck().get(id)).toBe(`moved with zotero-note ${PRIMARY}:NOTE0030`);
      expect(importWithSite(db, o).absorbed).toEqual([]);
    });

    it("repairs a work emptied by an earlier import", () => {
      const { o, old } = start();
      const into = db.prepare("SELECT id FROM works WHERE zotero_key = 'SURVIVOR'").pluck().get() as number;
      db.prepare("UPDATE quotes SET work_id = ? WHERE work_id = ?").run(into, old);
      expect(importWithSite(db, o).absorbed).toEqual([{ from: old, into, title: "Full Catastrophe" }]);
      expect(holdingsCounts(db).works.find((w) => w.work_id === into)).toMatchObject({ former_work_ids: [old] });
    });

    it("leaves an empty work alone when nothing says where its quotes went", () => {
      const { o, old } = start();
      db.prepare("DELETE FROM quote_origins WHERE kind = 'drupal' AND ref = '30#1'").run();
      db.prepare("UPDATE quotes SET work_id = NULL WHERE work_id = ?").run(old);
      expect(importWithSite(db, { ...o, drupal: undefined }).absorbed).toEqual([]);
      expect(db.prepare("SELECT COUNT(*) FROM works WHERE id = ?").pluck().get(old)).toBe(1);
    });
  });

  it("imports a quote it can't split as unparsed, out of the way", () => {
    addItem(db, PRIMARY, "NOTE0004", note("ATTILA01", `<p>"First quote, and a page inside (p. 3) it, then more." (p. 9)</p>`));
    importWithSite(db, opts());
    expect(quoteLike("First quote")).toMatchObject({ status: "unparsed", grade: "C" });
  });

  it("imports a Zotero note tagged margin as a note, reading concepts out of its words", () => {
    addItem(db, PRIMARY, "MARGIN01", note("ATTILA01", `<p>power, job loss — he means layoffs as discipline (p. 51)</p>`, ["margin", "politics"]));
    addItem(db, PRIMARY, "MARGIN02", note("ATTILA01", `<p>fear; .job-loss</p>`, ["Margin"]));
    addItem(db, PRIMARY, "MARGIN03", note("ATTILA01", `<p></p>`, ["margin"]));
    const s = importWithSite(db, opts());
    const prose = db.prepare("SELECT * FROM quotes WHERE comment LIKE '%layoffs%'").get() as Record<string, unknown>;
    expect(prose).toMatchObject({ kind: "note", text: "", comment: "he means layoffs as discipline", locator_kind: "page", locator: "51", grade: null, flags: "[]" });
    expect(tagsOf(prose.id)).toEqual([
      { tag: "job loss", origin: "text", slug: "job-loss" }, { tag: "politics", origin: "note", slug: null }, { tag: "power", origin: "text", slug: "power" },
    ]);
    const tagsOnly = db.prepare("SELECT q.* FROM quotes q JOIN quote_origins o ON o.quote_id = q.id WHERE o.ref = ?").get(`${PRIMARY}:MARGIN02`) as Record<string, unknown>;
    expect(tagsOnly).toMatchObject({ kind: "note", comment: null, locator_kind: "none" });
    expect(tagsOf(tagsOnly.id)).toEqual([{ tag: "fear", origin: "text", slug: "fear" }, { tag: "job loss", origin: "text", slug: "job-loss" }]);
    expect(s.skipped).toMatchObject({ "zotero margin note: empty": 1, "zotero note: other": 1 });
    expect(db.prepare("SELECT rowid FROM quotes_fts WHERE quotes_fts MATCH ?").pluck().all("layoffs")).toEqual([prose.id]);
  });

  it("leaves a removed concept's keyword mark off through a re-import", () => {
    addItem(db, PRIMARY, "NOTEKWIC", note("ATTILA01", `<p><span class="quote" title="fear">They find a <span class="kwic" title="fear">scapegoat</span> quickly.</span></p>`, ["fear"]));
    importWithSite(db, opts());
    const q = quoteLike("scapegoat quickly");
    expect(db.prepare("SELECT phrase, tag FROM quote_kwic WHERE quote_id = ?").all(q.id)).toEqual([{ phrase: "scapegoat", tag: "fear" }]);
    editQuote(db, { id: q.id as number, concepts: [] }, "jo@example.org");
    expect(db.prepare("SELECT COUNT(*) FROM quote_kwic WHERE quote_id = ?").pluck().get(q.id)).toBe(0);
    importWithSite(db, opts());
    expect(db.prepare("SELECT COUNT(*) FROM quote_kwic WHERE quote_id = ?").pluck().get(q.id)).toBe(0);
    expect(tagsOf(q.id)).toEqual([]);
  });

  it("indexes quotes for full-text search", () => {
    importWithSite(db, opts());
    const hits = db.prepare("SELECT rowid FROM quotes_fts WHERE quotes_fts MATCH ?").pluck().all("enemies");
    expect(hits).toEqual([quoteLike("worst enemies").id]);
    expect(db.prepare("SELECT rowid FROM quotes_fts WHERE quotes_fts MATCH ?").pluck().all("tags:politics")).toEqual(hits);
  });
});

describe("schema", () => {
  it("rebuilds a schema 6 quotes table to allow chapter locators, keeping its rows and what references them", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "quote-mcp-v6-"));
    try {
      const file = path.join(dir, "quotes.db");
      const v6 = openDb(file);
      // As schema 6 made it: no chapter kind, and no sentence triggers.
      for (const name of v6.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").pluck().all()) v6.exec(`DROP TRIGGER ${name as string}`);
      v6.pragma("foreign_keys = OFF");
      v6.pragma("legacy_alter_table = ON");
      const sql = (v6.prepare("SELECT sql FROM sqlite_master WHERE name = 'quotes'").pluck().get() as string).replace("'page', 'kindle', 'chapter', 'section', 'paragraph', 'none'", "'page', 'kindle', 'none'");
      v6.exec(`ALTER TABLE quotes RENAME TO q_old; ${sql}; DROP TABLE q_old; CREATE INDEX quotes_work ON quotes (work_id); DROP TABLE calibre_books;`);
      v6.pragma("legacy_alter_table = OFF");
      v6.pragma("foreign_keys = ON");
      v6.exec(`INSERT INTO quotes (id, text, text_key, locator_kind, locator, status, created_at, updated_at) VALUES (5, 'Kept', 'kept', 'page', '12', 'transcribed', 'then', 'then');
        INSERT INTO quote_tags (quote_id, tag, origin) VALUES (5, 'dignity', 'test');`);
      expect(() => v6.prepare("UPDATE quotes SET locator_kind = 'chapter' WHERE id = 5").run()).toThrow(/CHECK/);
      v6.pragma("user_version = 6");
      v6.close();

      const db7 = openDb(file);
      expect(db7.prepare("SELECT id, text, locator_kind, locator FROM quotes").all()).toEqual([{ id: 5, text: "Kept", locator_kind: "page", locator: "12" }]);
      db7.prepare("UPDATE quotes SET locator_kind = 'chapter', locator = '7.2' WHERE id = 5").run();
      // Schema 12: sections and paragraphs too.
      db7.prepare("UPDATE quotes SET locator_kind = 'section', locator = 'Introduction' WHERE id = 5").run();
      db7.prepare("UPDATE quotes SET locator_kind = 'chapter', locator = '7.2' WHERE id = 5").run();
      expect(db7.pragma("foreign_key_check")).toEqual([]);
      expect(db7.pragma("foreign_keys", { simple: true })).toBe(1);
      // The tag still belongs to the quote: deleting it cascades.
      db7.prepare("DELETE FROM quotes WHERE id = 5").run();
      expect(db7.prepare("SELECT COUNT(*) FROM quote_tags").pluck().get()).toBe(0);
      expect(db7.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'quotes' ORDER BY name").pluck().all()).toEqual(["quotes_text_key", "quotes_work"]);
      expect(db7.prepare("SELECT COUNT(*) FROM calibre_books").pluck().get()).toBe(0);
      db7.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stamps a schema 7 store's quotes from their origins when it migrates, and leaves stamps alone after", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "quote-mcp-v7-"));
    try {
      const file = path.join(dir, "quotes.db");
      const v7 = openDb(file);
      // As schema 7 made it: no provenance column, so no quote has a stamp.
      v7.exec("ALTER TABLE quotes DROP COLUMN provenance");
      v7.exec("ALTER TABLE concepts DROP COLUMN synset");
      const add = v7.prepare("INSERT INTO quotes (id, text, text_key, status, created_at, created_by, updated_at) VALUES (?, ?, ?, 'transcribed', '2026-10-01T00:00:00Z', ?, 'then')");
      const origin = v7.prepare("INSERT INTO quote_origins (kind, ref, quote_id, raw, imported_at) VALUES (?, ?, ?, ?, ?)");
      add.run(1, "From the old site", "old", "import");
      origin.run("drupal-quote", "q1", 1, "<p>From the old site</p>", "2026-10-01");
      origin.run("zotero-note", "users/1:N1", 1, "<p>From the old site</p>", "2026-09-01");
      add.run(2, "An agent's", "agent", "agent");
      origin.run("agent", "req-2", 2, "{}", "2026-11-10");
      add.run(3, "From corpus-mcp's admin page", "corpus", "corpus-mcp");
      origin.run("corpus", "7", 3, JSON.stringify({ source: { source: "admin" } }), "2026-11-10");
      add.run(4, "A Zotero note", "note", "import");
      origin.run("zotero-note", "users/1:N4", 4, "<p>A Zotero note</p>", "2026-11-12");
      add.run(5, "No origin at all", "none", null);
      v7.pragma("user_version = 7");
      v7.close();

      const db8 = openDb(file);
      expect(db8.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect((db8.prepare("PRAGMA table_info(concepts)").all() as { name: string }[]).map((c) => c.name)).toContain("synset");
      const stamps = () => Object.fromEntries((db8.prepare("SELECT id, provenance FROM quotes ORDER BY id").all() as { id: number; provenance: string }[])
        .map((r) => [r.id, JSON.parse(r.provenance)]));
      expect(stamps()).toMatchObject({
        1: { generative: false, channel: "drupal", inferred: true, at: "2026-10-01T00:00:00Z", by: "import", detail: null },
        2: { generative: true, channel: "mcp", inferred: true, by: "agent" },
        3: { generative: false, channel: "corpus-mcp", inferred: true },
        4: { generative: null, channel: "zotero", inferred: true },
        5: { generative: null, channel: "unknown", inferred: true, by: null },
      });
      // A stamp, once there, is never redone: opening the store again leaves every one as it was.
      db8.prepare("UPDATE quotes SET provenance = json_set(provenance, '$.by', 'someone') WHERE id = 4").run();
      const before = stamps();
      db8.close();
      const again = openDb(file);
      expect(Object.fromEntries((again.prepare("SELECT id, provenance FROM quotes ORDER BY id").all() as { id: number; provenance: string }[])
        .map((r) => [r.id, JSON.parse(r.provenance)]))).toEqual(before);
      expect(before[4].by).toBe("someone");
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a store alone for a dry run: it won't create one or migrate one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "quote-mcp-existing-"));
    try {
      const file = path.join(dir, "quotes.db");
      expect(() => openExisting(file)).toThrow();
      expect(existsSync(file)).toBe(false);
      openDb(file).close();
      openExisting(file).close();
      const old = new Database(file);
      old.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
      old.close();
      expect(() => openExisting(file)).toThrow(/Run migrate first/);
      const after = new Database(file, { readonly: true });
      expect(after.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION - 1);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds kind to a store made before notes, keeping its quotes as quotes", () => {
    const path = `${process.env.TMPDIR ?? "/tmp"}/quote-mcp-v1-${process.pid}.db`;
    const v1 = new Database(path);
    v1.exec(`CREATE TABLE quotes (id INTEGER PRIMARY KEY, work_id INTEGER, text TEXT NOT NULL, text_key TEXT NOT NULL,
      locator_kind TEXT NOT NULL DEFAULT 'none', locator TEXT, chapter_author TEXT, comment TEXT, attribution TEXT, source_url TEXT,
      status TEXT NOT NULL, grade TEXT, flags TEXT NOT NULL DEFAULT '[]', suspects TEXT NOT NULL DEFAULT '[]', edited INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, created_by TEXT, updated_at TEXT NOT NULL, updated_by TEXT);
      INSERT INTO quotes (text, text_key, status, created_at, updated_at) VALUES ('Old quote', 'oldquote', 'transcribed', 'then', 'then');
      PRAGMA user_version = 1;`);
    v1.close();
    const migrated = openDb(path);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(migrated.prepare("SELECT kind, text FROM quotes").get()).toEqual({ kind: "quote", text: "Old quote" });
    expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ocr_words'").get()).toEqual({ name: "ocr_words" });
    migrated.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  });

  it("adds the accepted-words table when migrating a schema 5 store", () => {
    const file = `${process.env.TMPDIR ?? "/tmp"}/quote-mcp-v5-${process.pid}.db`;
    const current = openDb(file);
    current.exec("DROP TABLE ocr_words");
    current.pragma("user_version = 5");
    current.close();
    expect(() => openExisting(file)).toThrow(/Run migrate first/);
    const migrated = openDb(file);
    expect(migrated.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(migrated.prepare("SELECT COUNT(*) FROM ocr_words").pluck().get()).toBe(0);
    migrated.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
  });
});
