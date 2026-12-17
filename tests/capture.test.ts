import { beforeEach, describe, expect, it } from "vitest";
import { type AnchorChange, type Book, type CorpusClient, CorpusError, type CorpusQuote, type Verified, addQuote, containsRun, fillChapterLocators, fillPageLocators, fillPlaceLocators, followAnchors, importCorpusQuotes, refreshCalibreBooks, retryAnchors, surroundings, zoteroRefresher } from "../src/capture.js";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.js";
import { ToolError } from "../src/common.js";
import { bookQuotes, handleCorpusQuotes } from "../src/corpus-api.js";
import { deleteQuote, editQuote, proposeFix, reviewProposal } from "../src/edits.js";
import type { DB } from "../src/db.js";
import { holdingsCounts } from "../src/holdings.js";
import { openingWord, promote, readsAlone, refreshSentences } from "../src/selection.js";
import { runImport } from "../src/import.js";
import { calibreAuthor, chapterLocator, citeQuote, getQuote, overview, searchQuotes, worklist } from "../src/queries.js";
import { drupal, makeStore } from "./fixture.js";
import { importWithSite } from "./seed.js";

const PRIMARY = "users/1";
const PAGE = "Mobbing is an emotional assault. It begins when an individual becomes the target of disrespectful behavior.";

const mobbingBook: Book = {
  calibre_uuid: "11111111-2222-3333-4444-555555555555", book_id: "main:42", title: "Mobbing", authors: ["Noa Davenport"], year: 1999,
  citekey: "davenport1999mobbing", zotero: { library: PRIMARY, key: "MOBB0001" },
};
const unfiledBook: Book = {
  calibre_uuid: "99999999-8888-7777-6666-555555555555", book_id: "main:7", title: "An Unfiled Ebook", authors: ["Roe, Richard"], year: 2020,
  citekey: null, zotero: null,
};

/** corpus-mcp as the agreed contract has it, over a few books, recording what it was sent. */
class FakeCorpus implements CorpusClient {
  baseUrl = "http://corpus.test";
  books = new Map<string, { book: Book; text: string | null }>([
    ["zotero:users/1/MOBB0001", { book: mobbingBook, text: PAGE }], ["main:42", { book: mobbingBook, text: PAGE }],
    [mobbingBook.calibre_uuid, { book: mobbingBook, text: PAGE }], ["main:7", { book: unfiledBook, text: "Work is a story we tell ourselves." }],
    [unfiledBook.calibre_uuid, { book: unfiledBook, text: "Work is a story we tell ourselves." }],
  ]);
  anchors = new Map<number, Record<string, unknown>>();
  verified: { book: string; text: string; file_page?: number }[] = [];
  /** Errors the next anchor POSTs throw, in order. */
  anchorErrors: CorpusError[] = [];
  booksFeed?: CorpusClient["booksFeed"];
  pages?: CorpusClient["pages"];

  async verify(r: { book: string; text: string; file_page?: number }): Promise<Verified> {
    this.verified.push(r);
    const entry = this.books.get(r.book);
    if (!entry) throw new CorpusError(404, "no-book", { error: "no-book" });
    if (entry.text === null) throw new CorpusError(404, "no-text", { error: "no-text", book: entry.book });
    const squash = (s: string) => s.toLowerCase().replace(/["“”'’]/g, "").replace(/\s+/g, " ").trim();
    const at = squash(entry.text).indexOf(squash(r.text));
    if (at < 0) return { match: false, closest: [{ page: 40, page_label: "40", section: null, locator: "p. 40", snippet: "«Mobbing» is an emotional…" }], book: entry.book };
    const text = entry.text.slice(at, at + squash(r.text).length);
    return {
      match: true, exact: text === r.text, text, locator: "p. 40", page_label: "40", section: "Chapter 1",
      anchor: { calibre_uuid: entry.book.calibre_uuid, sha256: "abc", start_page: 39, start_offset: at, end_page: 39, end_offset: at + text.length, text }, book: entry.book,
    };
  }

  async anchor(quoteId: number, anchor: Record<string, unknown>): Promise<unknown> {
    const error = this.anchorErrors.shift();
    if (error) throw error;
    this.anchors.set(quoteId, anchor);
    return { quote_id: quoteId, status: "verified", anchor };
  }

  log = "log-1";
  changes: AnchorChange[] = [];
  /** Two changes a page, so following them takes several. */
  async anchorChanges(since: number) {
    const after = this.changes.filter((c) => c.seq > since);
    return { log: this.log, changes: after.slice(0, 2), last: (after.slice(0, 2).at(-1) ?? this.changes.at(-1))?.seq ?? 0 };
  }

  async quotes(): Promise<CorpusQuote[]> {
    return [];
  }

  async dropAnchor(quoteId: number): Promise<void> {
    this.anchors.delete(quoteId);
  }
}

let db: DB;
let corpus: FakeCorpus;
const options = () => ({ corpus, primary: PRIMARY });
const saved = (r: Record<string, unknown>) => r.quote as { id: number; text: string; status: string; locator: string | null; work: { id: number; title: string } | null; flags: string[]; tags: { tag: string; concept: unknown }[] };
const rejects = async (p: Promise<unknown>, pattern: RegExp) => {
  await expect(p).rejects.toThrow(ToolError);
  await expect(p).rejects.toThrow(pattern);
};

beforeEach(() => {
  db = makeStore();
  corpus = new FakeCorpus();
});

describe("add_quote", () => {
  it("saves the book's wording, verified, and leaves the anchor with corpus-mcp", async () => {
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/MOBB0001`, text: "It begins when an individual becomes the TARGET", page: "40", tags: ["mobbing", "project:on-curiosity"] }, options());
    const q = saved(r);
    expect(r).toMatchObject({ saved: true, status: "verified", anchored: true });
    expect(q).toMatchObject({ text: "It begins when an individual becomes the target", status: "verified", locator: "p. 40", flags: [] });
    expect(q.work?.title).toMatch(/^Mobbing/);
    expect(q.tags.map((t) => [t.tag, !!t.concept])).toEqual([["mobbing", true], ["project:on-curiosity", false]]);
    expect(corpus.verified).toEqual([{ book: `zotero:${PRIMARY}/MOBB0001`, text: "It begins when an individual becomes the TARGET", file_page: 40 }]);
    expect(corpus.anchors.get(q.id)).toMatchObject({ calibre_uuid: mobbingBook.calibre_uuid });
    expect((r.warnings as string[]).join(" ")).toMatch(/book's wording/);
    const history = db.prepare("SELECT kind, before, after FROM history WHERE quote_id = ?").get(q.id);
    expect(history).toEqual({ kind: "added", before: "It begins when an individual becomes the TARGET", after: q.text });
    expect(searchQuotes(db, { query: "individual target" }).quotes.map((x) => x.id)).toEqual([q.id]);
  });

  it("preserves extracted line breaks when citing, with the book and its place", async () => {
    corpus.books.set("main:7", { book: unfiledBook, text: "Work is a story\nwe tell ourselves.\nAnd then\nit ends." });
    const r = await addQuote(db, { work: "main:7", text: "Work is a story we tell ourselves. And then it ends." }, options());
    expect((r.book as Book).book_id).toBe("main:7");
    const id = saved(r).id;
    expect(saved(r).text).toBe("Work is a story\nwe tell ourselves.\nAnd then\nit ends.");
    expect(citeQuote(db, id)).toMatchObject({
      quote: "Work is a story\nwe tell ourselves.\nAnd then\nit ends.", book: { book_id: "main:7", calibre_uuid: unfiledBook.calibre_uuid },
      position: { section: "Chapter 1", page_label: "40" },
    });
    const again = await addQuote(db, { work: "main:7", text: "Work is a story we tell ourselves. And then it ends." }, options());
    expect(again).toMatchObject({ saved: false, book: { book_id: "main:7" } });
    const other = db.prepare("SELECT id FROM quotes WHERE id != ? AND kind = 'quote' LIMIT 1").pluck().get(id) as number;
    expect(citeQuote(db, other)).not.toHaveProperty("position");
  });

  it("preserves Pandoc paragraphs, verse, lists, and code in citations and the reader feed", async () => {
    const text = "A verse line\nAnother line.\n\n- First item\n- Second item\n\n    code()\n      indented()";
    // The verify response is canonical extraction output, not the caller's whitespace.
    corpus.verify = async () => ({ match: true, exact: false, text, locator: null, page_label: null, section: "Verse",
      anchor: { calibre_uuid: unfiledBook.calibre_uuid, sha256: "abc", text }, book: unfiledBook });
    const id = saved(await addQuote(db, { work: "main:7", text: "A verse line Another line." }, options())).id;
    for (const flags of [[], ["anchor_lost"]]) {
      db.prepare("UPDATE quotes SET flags = ? WHERE id = ?").run(JSON.stringify(flags), id);
      expect(citeQuote(db, id).quote).toBe(text);
      for (const book of ["main:7", unfiledBook.calibre_uuid]) {
        expect(bookQuotes(db, book).quotes).toEqual([expect.objectContaining({ id, text, prose: text })]);
      }
    }
    // Editorial marks remain the quote's own text, rather than being replaced with anchor.text.
    const edited = text.replace("A verse", "[A] *verse*");
    db.prepare("UPDATE quotes SET text = ? WHERE id = ?").run(edited, id);
    expect(citeQuote(db, id).quote).toBe(edited);
    expect(bookQuotes(db, "main:7").quotes[0].prose).toBe(edited);
  });

  it("gives a new quote an id past a deleted one's", async () => {
    const first = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options())).id;
    await deleteQuote(db, corpus, first, "testing ids", "agent");
    const next = saved(await addQuote(db, { work: "main:42", text: "disrespectful behavior" }, options())).id;
    expect(next).toBeGreaterThan(first);
  });

  it("finds the work by citekey or quote:<id> as well", async () => {
    const work = db.prepare("SELECT id FROM works WHERE zotero_key = 'MOBB0001'").pluck().get() as number;
    const byCitekey = saved(await addQuote(db, { work: "davenport1999mobbing", text: "Mobbing is an emotional assault. It begins" }, options()));
    expect(byCitekey.work?.id).toBe(work);
    expect(corpus.verified.at(-1)?.book).toBe(`zotero:${PRIMARY}/MOBB0001`);
    const byId = await addQuote(db, { work: `quote:${work}`, text: "disrespectful behavior" }, options());
    expect(saved(byId).work?.id).toBe(work);
  });

  it("saves nothing when the words aren't in the book, and gives the closest passages", async () => {
    const before = db.prepare("SELECT COUNT(*) FROM quotes").pluck().get();
    await rejects(addQuote(db, { work: "main:42", text: "Words the book never says" }, options()), /Not found in Mobbing.*Nothing was saved.*«Mobbing»/);
    expect(db.prepare("SELECT COUNT(*) FROM quotes").pluck().get()).toBe(before);
  });

  it("saves a paper book's quote transcribed, with the page given", async () => {
    const work = db.prepare("SELECT id FROM works WHERE title = 'A Book Nobody Filed'").pluck().get() as number;
    const r = await addQuote(db, { work: `quote:${work}`, text: "Dignity is not negotiable.", page: "12" }, options());
    expect(r).toMatchObject({ saved: true, status: "transcribed", anchored: false });
    expect(saved(r)).toMatchObject({ status: "transcribed", locator: "p. 12", flags: [] });
    expect(corpus.verified).toEqual([]);
  });

  it("saves transcribed when corpus-mcp has no book, or no text, for the work", async () => {
    corpus.books.delete("zotero:users/1/MOBB0001");
    const noBook = await addQuote(db, { work: `zotero:${PRIMARY}/MOBB0001`, text: "Something typed from the paper copy." }, options());
    expect(noBook).toMatchObject({ status: "transcribed" });
    expect((noBook.warnings as string[]).join(" ")).toMatch(/no Calibre book/);
    corpus.books.set("main:42", { book: mobbingBook, text: null });
    const noText = await addQuote(db, { work: "main:42", text: "Something from a scan with no text layer." }, options());
    expect(noText).toMatchObject({ status: "transcribed" });
    expect(saved(noText).work?.id).toBe(saved(noBook).work?.id);
  });

  it("asks which book when a key names several", async () => {
    corpus.verify = async () => {
      throw new CorpusError(409, "ambiguous", { error: "ambiguous", books: [mobbingBook, { ...mobbingBook, book_id: "main:43", year: 2005 }] });
    };
    await rejects(addQuote(db, { work: "davenport1999mobbing", text: "It begins when an individual" }, options()), /main:42.*main:43/);
  });

  it("files a Calibre book not in Zotero as an unmatched work, once", async () => {
    const a = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options()));
    const b = saved(await addQuote(db, { work: unfiledBook.calibre_uuid, text: "a story we tell ourselves" }, options()));
    expect(a.work?.title).toBe("An Unfiled Ebook");
    expect(b.work?.id).toBe(a.work?.id);
    expect(holdingsCounts(db, PRIMARY).works.find((w) => w.work_id === a.work?.id)).toMatchObject({ match: "unmatched", calibre_uuid: unfiledBook.calibre_uuid, quotes: 2, verified: 2 });
  });

  it("finds a Calibre book's quotes by any key holdings gives for its work (#46)", async () => {
    const a = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options()));
    const found = (work: string) => searchQuotes(db, { work }).quotes.map((q) => q.id);
    for (const key of [`calibre:${unfiledBook.calibre_uuid}`, `CALIBRE:${unfiledBook.calibre_uuid.toUpperCase()}`, unfiledBook.calibre_uuid, "main:7", `quote:${a.work!.id}`]) {
      expect(found(key), key).toEqual([a.id]);
    }
    // worklist's work takes the same keys.
    db.prepare("UPDATE quotes SET flags = json('[\"no_locator\"]') WHERE id = ?").run(a.id);
    const queue = worklist(db, "no_locator", { work: `calibre:${unfiledBook.calibre_uuid}` });
    expect("quotes" in queue && queue.quotes.map((q) => q.id)).toEqual([a.id]);
    // Another book's key finds none of them; an unknown book id is matched as a citekey or title would be.
    expect(found("main:42")).toEqual([]);
    expect(found("main:999")).toEqual([]);
    expect(found("calibre:00000000-0000-0000-0000-000000000000")).toEqual([]);
    // corpus-mcp has matched the book to a Zotero item the store hasn't folded the work into yet: the item's key finds it.
    db.prepare("UPDATE calibre_books SET data = json_set(data, '$.zotero', json('{\"library\":\"users/1\",\"key\":\"ABCD1234\"}')) WHERE calibre_uuid = ?").run(unfiledBook.calibre_uuid);
    expect(found("zotero:users/1/ABCD1234")).toEqual([a.id]);
  });

  it("names a quote's work to agents by its key, never a bare number beside the quote's id (#47)", async () => {
    const a = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options()));
    const server = createServer(db, [], { writer: () => db, corpus, primary: PRIMARY });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await server.connect(y);
    const client = new Client({ name: "some-agent", version: "0.9" });
    await client.connect(x);
    try {
      const call = async (name: string, args: Record<string, unknown>) =>
        JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text);
      const key = `quote:${a.work!.id}`;
      const found = await call("search_quotes", { work: "main:7" });
      expect(found.works).toEqual([key]);
      expect(found.quotes[0]).toMatchObject({ id: a.id, work: { key, title: "An Unfiled Ebook" } });
      expect(found.quotes[0].work).not.toHaveProperty("id");
      expect((await call("get_quote", { id: a.id })).work).toEqual(expect.objectContaining({ key }));
      expect((await call("get_quote", { id: a.id })).work).not.toHaveProperty("id");
      // The key finds the work's quotes again.
      expect((await call("search_quotes", { work: key })).quotes.map((q: { id: number }) => q.id)).toEqual([a.id]);
      // A retry of add_quote answers with the same shape.
      const again = await call("add_quote", { work: "main:7", text: "Work is a story" });
      expect(again.quote.work).toMatchObject({ key });
      expect(again.quote.work).not.toHaveProperty("id");
    } finally {
      await client.close();
    }
  });

  it("returns the quote already saved for a retry, by request_id or by the same words", async () => {
    const first = saved(await addQuote(db, { work: "main:42", text: "an individual becomes the target", request_id: "r1" }, options()));
    expect(await addQuote(db, { work: "main:42", text: "something else entirely", request_id: "r1" }, options())).toMatchObject({ saved: false, quote: { id: first.id } });
    expect(await addQuote(db, { work: "main:42", text: "An individual becomes the target" }, options())).toMatchObject({ saved: false, quote: { id: first.id } });
    // The fixture's own quote from the old site counts too.
    expect(await addQuote(db, { work: "main:42", text: "Mobbing is an emotional assault." }, options())).toMatchObject({ saved: false, reason: /already has/ });
  });

  it("verifies again when the anchor is stale, and flags the quote when corpus-mcp can't take it", async () => {
    corpus.anchorErrors = [new CorpusError(409, "stale-anchor", { error: "stale-anchor" })];
    const fresh = await addQuote(db, { work: "main:42", text: "disrespectful behavior" }, options());
    expect(fresh).toMatchObject({ anchored: true });
    expect(corpus.verified.length).toBe(2);

    // The anchor verified again is the one kept, and the sentence check reads its book text.
    const verify = corpus.verify.bind(corpus);
    corpus.verify = async (r) => {
      const v = await verify(r);
      return v.match && corpus.verified.length > 3 ? { ...v, anchor: { ...v.anchor, sha256: "def", prefix: "In other words, ", suffix: " The" } } : v;
    };
    corpus.anchorErrors = [new CorpusError(409, "stale-anchor", { error: "stale-anchor" })];
    const moved = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual" }, options())).id;
    const kept = JSON.parse(db.prepare("SELECT raw FROM quote_origins WHERE quote_id = ? AND kind = 'agent'").pluck().get(moved) as string) as { anchor: unknown };
    expect(kept.anchor).toEqual(corpus.anchors.get(moved));
    expect(kept.anchor).toMatchObject({ sha256: "def" });
    expect(JSON.parse(db.prepare("SELECT sentence FROM quotes WHERE id = ?").pluck().get(moved) as string)).toMatchObject({ starts: false, judged_by: "source" });
    corpus.verify = verify;

    corpus.anchorErrors = [0, 1, 2].map(() => new CorpusError(0, "unreachable"));
    const pending = await addQuote(db, { work: "main:42", text: "the target of disrespectful" }, options());
    const id = saved(pending).id;
    expect(pending).toMatchObject({ saved: true, status: "verified", anchored: false, quote: { flags: ["anchor_missing"] } });
    expect(await retryAnchors(db, corpus)).toEqual({ tried: 1, stored: 1 });
    expect(corpus.anchors.has(id)).toBe(true);
    expect(searchQuotes(db, { flag: "anchor_missing" as never, status: "any" }).total).toBe(0);
  });

  it("checks a Calibre book's work against the book again, by quote:<id> or its UUID, and without corpus-mcp saves it transcribed", async () => {
    const work = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).work!.id;
    const again = await addQuote(db, { work: `quote:${work}`, text: "we tell ourselves", page: "12-13" }, options());
    expect(again).toMatchObject({ status: "verified", quote: { work: { id: work } } });
    expect(corpus.verified.at(-1)).toEqual({ book: unfiledBook.calibre_uuid, text: "we tell ourselves", file_page: 12 });
    const off = await addQuote(db, { work: unfiledBook.calibre_uuid, text: "Typed while corpus-mcp was off." }, { corpus: null, primary: PRIMARY });
    expect(off).toMatchObject({ status: "transcribed", quote: { work: { id: work } } });
    await rejects(addQuote(db, { work: "main:7", text: "Typed while corpus-mcp was off." }, { corpus: null, primary: PRIMARY }), /find_work/);
  });

  it("returns the saved quote for a retry when corpus-mcp is down, or when two retries race", async () => {
    const first = saved(await addQuote(db, { work: "davenport1999mobbing", text: "the target of disrespectful behavior" }, options()));
    corpus.verify = async () => {
      throw new CorpusError(0, "unreachable");
    };
    expect(await addQuote(db, { work: "davenport1999mobbing", text: "The target of disrespectful behavior" }, options())).toMatchObject({ saved: false, quote: { id: first.id } });
    corpus = new FakeCorpus();
    const [a, b] = await Promise.all([1, 2].map(() => addQuote(db, { work: "main:42", text: "an individual becomes", request_id: "race" }, options())));
    expect([a.saved, b.saved].sort()).toEqual([false, true]);
    expect(saved(a).id).toBe(saved(b).id);
  });

  it("verifies a stale anchor again only once", async () => {
    corpus.anchorErrors = [1, 2].map(() => new CorpusError(409, "stale-anchor", { error: "stale-anchor" }));
    const r = await addQuote(db, { work: "main:42", text: "disrespectful behavior" }, options());
    expect(r).toMatchObject({ anchored: false, quote: { flags: ["anchor_missing"] } });
    expect(corpus.verified.length).toBe(2);
  });

  it("refuses text over the limit, and works it can't find", async () => {
    await rejects(addQuote(db, { work: "main:42", text: "x".repeat(2001) }, options()), /limit is 2000/);
    await rejects(addQuote(db, { work: "nobody2000nothing", text: "words" }, options()), /No work for/);
    await rejects(addQuote(db, { work: "quote:99999", text: "words" }, options()), /No work quote:99999/);
  });

  it("is left alone by the import's OCR check once verified", async () => {
    const id = saved(await addQuote(db, { work: "main:42", text: "disrespectful behavior" }, options())).id;
    importWithSite(db, { drupal, primary: PRIMARY, sources: [PRIMARY], dictionary: new Set(["mobbing"]) });
    expect(db.prepare("SELECT flags FROM quotes WHERE id = ?").pluck().get(id)).toBe("[]");
  });
});

describe("lengthening a saved quote (add_quote's extends)", () => {
  const LONG = "It begins when an individual becomes the target of disrespectful behavior.";
  const fragment = async (text = "becomes the target") => saved(await addQuote(db, { work: "main:42", text, tags: ["mobbing"], comment: "the onset" }, options())).id;

  it("gives an agent's fragment the whole passage in place: same number, tags, and comment; new text, place, and anchor", async () => {
    const id = await fragment();
    const before = db.prepare("SELECT COUNT(*) FROM quotes").pluck().get();
    const r = await addQuote(db, { work: "main:42", text: LONG, extends: id, tags: ["project:on-curiosity"], request_id: "ext-1" }, options());
    expect(r).toMatchObject({ saved: true, extended: id, status: "verified", anchored: true, quote: { id, text: LONG, status: "verified" } });
    expect(saved(r).tags.map((t) => t.tag).sort()).toEqual(["mobbing", "project:on-curiosity"]);
    expect(getQuote(db, id).comment).toBe("the onset");
    expect(corpus.anchors.get(id)).toMatchObject({ text: LONG });
    expect(db.prepare("SELECT kind, before, after FROM history WHERE quote_id = ? ORDER BY id DESC").get(id)).toEqual({ kind: "extended", before: "becomes the target", after: LONG });
    expect(db.prepare("SELECT COUNT(*) FROM quotes").pluck().get()).toBe(before);
    expect(searchQuotes(db, { query: "disrespectful" }).quotes.map((q) => q.id)).toEqual([id]);
    // The whole sentence now, read from the new anchor.
    expect(JSON.parse(db.prepare("SELECT sentence FROM quotes WHERE id = ?").pluck().get(id) as string)).toMatchObject({ starts: true, ends: true });
    // A retry returns it, unchanged; the same words again change nothing.
    expect(await addQuote(db, { work: "main:42", text: LONG, extends: id, request_id: "ext-1" }, options())).toMatchObject({ saved: false, quote: { id, text: LONG } });
    expect(await addQuote(db, { work: "main:42", text: LONG, extends: id }, options())).toMatchObject({ saved: false, quote: { id } });
  });

  it("refuses a quote a person saved, edited, or promoted, before asking corpus-mcp", async () => {
    const person = await fragment("becomes the target");
    db.prepare("UPDATE quotes SET provenance = json_set(provenance, '$.generative', json('false')) WHERE id = ?").run(person);
    await rejects(addQuote(db, { work: "main:42", text: LONG, extends: person }, options()), /wasn't saved by an agent/);
    const edited = await fragment("disrespectful behavior");
    db.prepare("UPDATE quotes SET edited = 1 WHERE id = ?").run(edited);
    await rejects(addQuote(db, { work: "main:42", text: LONG, extends: edited }, options()), /edited by a person/);
    const promoted = await fragment("an individual");
    promote(db, promoted, "owner@example.com");
    await rejects(addQuote(db, { work: "main:42", text: LONG, extends: promoted }, options()), /promoted/);
    expect(corpus.verified.map((v) => v.text)).not.toContain(LONG);
    await rejects(addQuote(db, { work: "main:42", text: LONG, extends: 99999 }, options()), /no quote 99999/);
    // The reader's selections are a person's.
    await rejects(addQuote(db, { work: "main:42", text: LONG, extends: person }, { ...options(), reader: true }), /Only an agent's add_quote/);
  });

  it("refuses text that doesn't hold the quote's words whole, or isn't in the book, and leaves the quote as it was", async () => {
    const id = await fragment();
    await rejects(addQuote(db, { work: "main:42", text: "Mobbing is an emotional assault.", extends: id }, options()), /aren't a run of the new text/);
    await rejects(addQuote(db, { work: "main:42", text: "Words the book doesn't have.", extends: id }, options()), /Not found/);
    // Words cut from inside a word aren't a run of the whole word.
    const cut = await fragment("egins when an");
    await rejects(addQuote(db, { work: "main:42", text: "It begins when an individual", extends: cut }, options()), /aren't a run/);
    expect(getQuote(db, id)).toMatchObject({ text: "becomes the target" });
    expect(db.prepare("SELECT COUNT(*) FROM history WHERE kind = 'extended'").pluck().get()).toBe(0);
  });

  it("lengthens a fragment longer than the 120 letters the duplicate check compares", async () => {
    const opening = "Mobbing is an emotional assault. It begins when an individual becomes the target of disrespectful and harmful behavior at work, from colleagues and managers alike";
    const long = `${opening} and grows.`;
    corpus.books.set("main:42", { book: mobbingBook, text: `${long} Then it spreads.` });
    expect(opening.replace(/[^a-z]/gi, "").length).toBeGreaterThan(120);
    const id = saved(await addQuote(db, { work: "main:42", text: opening }, options())).id;
    expect(await addQuote(db, { work: "main:42", text: long, extends: id }, options())).toMatchObject({ saved: true, extended: id, quote: { text: long } });
  });

  it("refuses when a person promotes the quote while corpus-mcp is checking the words", async () => {
    const id = await fragment();
    const verify = corpus.verify.bind(corpus);
    corpus.verify = async (r) => {
      promote(db, id, "owner@example.com");
      return verify(r);
    };
    await rejects(addQuote(db, { work: "main:42", text: LONG, extends: id }, options()), /promoted.*quote \d+ is unchanged/);
    expect(getQuote(db, id)).toMatchObject({ text: "becomes the target" });
  });

  it("posts only the new anchor when corpus-mcp couldn't take it at once", async () => {
    const id = await fragment();
    corpus.anchorErrors = [0, 1, 2].map(() => new CorpusError(0, "unreachable"));
    expect(await addQuote(db, { work: "main:42", text: LONG, extends: id }, options())).toMatchObject({ saved: true, anchored: false, quote: { flags: ["anchor_missing"] } });
    corpus.anchors.clear();
    expect(await retryAnchors(db, corpus)).toEqual({ tried: 1, stored: 1 });
    expect(corpus.anchors.get(id)).toMatchObject({ text: LONG });
  });

  it("reads a run as whole words, wherever the spacing differs", () => {
    expect(containsRun(LONG, "becomes the target")).toBe(true);
    expect(containsRun(LONG, "becomes  the\ntarget")).toBe(true);
    expect(containsRun(LONG, "egins when")).toBe(false);
    expect(containsRun(LONG, "the targ")).toBe(false);
    expect(containsRun(LONG, "behavior.")).toBe(true);
    expect(containsRun("a cat and a cat", "cat")).toBe(true);
    expect(containsRun("concatenate cat", "cat")).toBe(true);
    expect(containsRun(LONG, "")).toBe(false);
  });
});

describe("a work filed in Zotero since the last import", () => {
  const fileBook = () => db.prepare("INSERT INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, 'NEWB0001', 2, 'book', NULL, 0, ?)")
    .run(PRIMARY, JSON.stringify({ itemType: "book", title: "Just Filed", citationKey: "filed2026just", creators: [{ creatorType: "author", lastName: "Filer", firstName: "Ann" }] }));

  it("refreshes the mirror once and saves the quote, by item key or citekey", async () => {
    let refreshes = 0;
    const refreshZotero = async () => { refreshes++; fileBook(); };
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/NEWB0001`, text: "Words from a paper book.", page: "3" }, { ...options(), refreshZotero });
    expect(r).toMatchObject({ saved: true, status: "transcribed" });
    expect(saved(r).work?.title).toBe("Just Filed");
    expect(refreshes).toBe(1);
    // Now in the mirror: the citekey finds it without another refresh.
    await addQuote(db, { work: "filed2026just", text: "More words from it." }, { ...options(), refreshZotero });
    expect(refreshes).toBe(1);
  });

  it("finds a citekey that only the refresh brings in", async () => {
    const r = await addQuote(db, { work: "filed2026just", text: "Words from a paper book." }, { ...options(), refreshZotero: async () => { fileBook(); } });
    expect(saved(r).work?.title).toBe("Just Filed");
  });

  it("still says what's missing when the refresh doesn't bring it, or fails", async () => {
    await rejects(addQuote(db, { work: "nobody2000nothing", text: "words" }, { ...options(), refreshZotero: async () => {} }), /No work for/);
    await rejects(addQuote(db, { work: `zotero:${PRIMARY}/NEWB0001`, text: "words" }, { ...options(), refreshZotero: async () => { throw new Error("holdings-mcp down"); } }),
      /isn't in the Zotero mirror yet.*Refreshing the mirror just now: the refresh failed: holdings-mcp down/);
    // A refresh that reports a failure still has its result looked at: the sync may have brought the book.
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/NEWB0001`, text: "words" }, { ...options(), refreshZotero: async () => { fileBook(); return "holdings-mcp answered 500 to the refresh, so the mirror may be behind"; } });
    expect(r).toMatchObject({ saved: true });
  });

  it("doesn't refresh for a work that isn't a Zotero key", async () => {
    let refreshes = 0;
    await rejects(addQuote(db, { work: "quote:99999", text: "words" }, { ...options(), refreshZotero: async () => { refreshes++; } }), /No work quote:99999/);
    expect(refreshes).toBe(0);
  });

  it("asks holdings-mcp to refresh, then syncs each library from its stored version", async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/api/refresh") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ changed: 1, errors: [] }));
      if (url.pathname === `/zotero/${PRIMARY}/items`) {
        const page = url.searchParams.get("start") === "0"
          ? [{ key: "NEWB0001", version: 7, data: { itemType: "book", title: "Just Filed", citationKey: "filed2026just" } }] : [];
        return res.writeHead(200, { "content-type": "application/json", "last-modified-version": "7", "total-results": "1" }).end(JSON.stringify(page));
      }
      if (url.pathname === `/zotero/${PRIMARY}/deleted`) return res.writeHead(200, { "content-type": "application/json", "last-modified-version": "7" }).end(JSON.stringify({ items: [] }));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as { port: number };
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '5')").run(`zotero_version:${PRIMARY}`);
      const refresh = zoteroRefresher(() => db, { QUOTE_ZOTERO_LIBRARY: PRIMARY, QUOTE_ZOTERO_API: `http://127.0.0.1:${port}/zotero` });
      expect(refresh).toBeDefined();
      await Promise.all([refresh!(), refresh!()]);
      expect(seen[0]).toBe("POST /api/refresh");
      expect(seen.filter((s) => s.startsWith("POST")).length).toBe(1);
      expect(seen.some((s) => s.startsWith(`GET /zotero/${PRIMARY}/items?`) && s.includes("since=5"))).toBe(true);
      expect(db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(`zotero_version:${PRIMARY}`)).toBe("7");
      const r = await addQuote(db, { work: "filed2026just", text: "Words from a paper book." }, options());
      expect(saved(r).work?.title).toBe("Just Filed");
    } finally {
      server.close();
    }
  });

  it("syncs even when holdings-mcp's refresh fails, and says what failed", async () => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/api/refresh") return res.writeHead(500).end("boom");
      if (url.pathname === `/zotero/${PRIMARY}/items`) {
        const page = url.searchParams.get("start") === "0" ? [{ key: "NEWB0001", version: 7, data: { itemType: "book", title: "Just Filed" } }] : [];
        return res.writeHead(200, { "content-type": "application/json", "last-modified-version": "7", "total-results": "1" }).end(JSON.stringify(page));
      }
      if (url.pathname === `/zotero/${PRIMARY}/deleted`) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [] }));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as { port: number };
      const refresh = zoteroRefresher(() => db, { QUOTE_ZOTERO_LIBRARY: PRIMARY, QUOTE_ZOTERO_API: `http://127.0.0.1:${port}/zotero` })!;
      expect(await refresh()).toMatch(/holdings-mcp answered 500 to the refresh, so the mirror may be behind/);
      expect(db.prepare("SELECT COUNT(*) FROM zotero_items WHERE key = 'NEWB0001'").pluck().get()).toBe(1);
    } finally {
      server.close();
    }
  });

  it("isn't set up without a Zotero library", () => {
    expect(zoteroRefresher(() => db, {})).toBeUndefined();
  });
});

describe("taking over corpus-mcp's quotes", () => {
  const theirs = (id: number, book: Book, text: string, labels: string[], note: string | null = null): CorpusQuote => ({
    id, book_id: book.book_id, calibre_uuid: book.calibre_uuid, title: book.title, text, note, labels, page: 40, status: "verified", created_by: "claude", created_at: "2026-10-01T00:00:00Z",
  });
  const quotes = [
    theirs(1, mobbingBook, "It begins when an individual becomes the target", ["confirmation bias"], "Why it matters."),
    theirs(2, unfiledBook, "Work is a story", ["curiosity", "test:standalone-article"]),
    theirs(3, unfiledBook, "Work is a story we tell ourselves.", ["project:on-curiosity", "curiosity"]),
    theirs(4, mobbingBook, "Words this book doesn't have", ["curiosity"]),
  ];

  it("checks each again, saves it with origin corpus and its tags as written, and posts its anchor", async () => {
    const r = await importCorpusQuotes(db, corpus, quotes, { primary: PRIMARY, skip: [2] });
    expect(r.map((x) => [x.corpus_id, x.status ?? x.skipped ?? "error"])).toEqual([[1, "verified"], [2, "asked to skip"], [3, "verified"], [4, "error"]]);
    expect(r[3].error).toMatch(/Not found/);
    const [one, three] = [r[0].quote_id!, r[2].quote_id!];
    expect(corpus.anchors.has(one) && corpus.anchors.has(three)).toBe(true);
    expect(db.prepare("SELECT kind, ref FROM quote_origins WHERE quote_id IN (?, ?) ORDER BY ref").all(one, three)).toEqual([{ kind: "corpus", ref: "1" }, { kind: "corpus", ref: "3" }]);
    const q3 = db.prepare("SELECT created_by, comment FROM quotes WHERE id = ?").get(three);
    expect(q3).toEqual({ created_by: "corpus-mcp:claude", comment: null });
    expect(db.prepare("SELECT comment FROM quotes WHERE id = ?").pluck().get(one)).toBe("Why it matters.");
    expect(db.prepare("SELECT tag FROM quote_tags WHERE quote_id = ? ORDER BY tag").pluck().all(three)).toEqual(["curiosity", "project:on-curiosity"]);
    const unfiled = holdingsCounts(db, PRIMARY).works.find((w) => w.work_id === db.prepare("SELECT work_id FROM quotes WHERE id = ?").pluck().get(three));
    expect(unfiled).toMatchObject({ match: "unmatched", calibre_uuid: unfiledBook.calibre_uuid, verified: 1 });

    const again = await importCorpusQuotes(db, corpus, quotes, { primary: PRIMARY, skip: [2, 4] });
    expect(again.filter((x) => x.skipped === "already taken").map((x) => [x.corpus_id, x.quote_id])).toEqual([[1, one], [3, three]]);
  });

  it("takes over a quote whose words the work already has: checked again, origin and tags added, anchor posted", async () => {
    const mine = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target", tags: ["mobbing"] }, options())).id;
    corpus.anchors.clear();
    const before = corpus.verified.length;
    const [r] = await importCorpusQuotes(db, corpus, [quotes[0]], { primary: PRIMARY });
    expect(r).toMatchObject({ corpus_id: 1, quote_id: mine, taken_over: true, anchored: true, status: "verified" });
    expect(corpus.verified.length).toBe(before + 1);
    expect(corpus.anchors.has(mine)).toBe(true);
    expect(db.prepare("SELECT kind FROM quote_origins WHERE quote_id = ? ORDER BY kind").pluck().all(mine)).toEqual(["agent", "corpus"]);
    expect(db.prepare("SELECT tag FROM quote_tags WHERE quote_id = ? ORDER BY tag").pluck().all(mine)).toEqual(["confirmation bias", "mobbing"]);
    expect(db.prepare("SELECT flags FROM quotes WHERE id = ?").pluck().get(mine)).toBe("[]");
    expect(db.prepare("SELECT COUNT(*) FROM history WHERE quote_id = ? AND kind = 'taken_over'").pluck().get(mine)).toBe(1);
    expect(db.prepare("SELECT tags FROM quotes_fts WHERE rowid = ?").pluck().get(mine)).toMatch(/confirmation bias/);
    const [again] = await importCorpusQuotes(db, corpus, [quotes[0]], { primary: PRIMARY });
    expect(again).toMatchObject({ quote_id: mine, skipped: "already taken" });
  });

  it("changes nothing on a dry run", async () => {
    const before = db.prepare("SELECT COUNT(*) FROM quotes").pluck().get();
    const r = await importCorpusQuotes(db, corpus, quotes, { primary: PRIMARY, dryRun: true });
    expect(r.every((x) => x.skipped?.startsWith("dry run"))).toBe(true);
    expect(db.prepare("SELECT COUNT(*) FROM quotes").pluck().get()).toBe(before);
    expect(corpus.verified).toEqual([]);
  });
});

describe("following corpus-mcp's anchor changes", () => {
  const change = (seq: number, quote_id: number, kind: AnchorChange["kind"], anchor: Record<string, unknown> | null = null): AnchorChange =>
    ({ seq, quote_id, kind, status: kind === "orphaned" ? "orphaned" : "verified", anchor, at: "2026-11-03T00:00:00Z" });
  const flags = (id: number) => JSON.parse(db.prepare("SELECT flags FROM quotes WHERE id = ?").pluck().get(id) as string) as string[];
  const kept = (id: number) => JSON.parse(db.prepare("SELECT raw FROM quote_origins WHERE quote_id = ? AND kind = 'agent'").pluck().get(id) as string).anchor;

  it("flags a quote whose anchor is orphaned, keeps it verified, and clears the flag when it's found again", async () => {
    const id = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options())).id;
    const moved = { calibre_uuid: mobbingBook.calibre_uuid, sha256: "new", start_page: 41, start_offset: 3, text: "x" };
    const good = kept(id);
    corpus.changes = [change(1, id, "stored", good), change(2, 9999, "orphaned"), change(3, id, "orphaned", { ...good, sha256: null })];
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 3, lost: 1, found: 0, updated: 0, from: 0, to: 3 });
    expect(kept(id)).toEqual(good);
    expect(flags(id)).toEqual(["anchor_lost"]);
    expect(db.prepare("SELECT status FROM quotes WHERE id = ?").pluck().get(id)).toBe("verified");
    expect((worklist(db, "anchor_lost") as { quotes: { id: number }[] }).quotes.map((q) => q.id)).toEqual([id]);
    expect((citeQuote(db, id).warnings as string[]).join(" ")).toMatch(/no longer finds these words/);

    corpus.changes.push(change(4, id, "found", moved));
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 1, lost: 0, found: 1, updated: 1, from: 3, to: 4 });
    expect(flags(id)).toEqual([]);
    expect(kept(id)).toEqual(moved);
    expect(db.prepare("SELECT kind FROM history WHERE quote_id = ? ORDER BY id").pluck().all(id)).toEqual(["added", "anchor_lost", "anchor_found"]);
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 0, from: 4, to: 4 });
  });

  it("starts a new, empty log at 0, so its first change isn't skipped", async () => {
    const id = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options())).id;
    corpus.changes = [change(1, id, "stored", kept(id)), change(2, id, "stored", kept(id)), change(3, id, "stored", kept(id))];
    await followAnchors(db, corpus);
    corpus.log = "log-2";
    corpus.changes = [];
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 0, from: 0, to: 0 });
    corpus.changes = [change(1, id, "orphaned")];
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 1, lost: 1 });
  });

  it("keeps a verified quote's words, status, and anchor flags when its Zotero note changes", () => {
    importWithSite(db, { drupal, primary: PRIMARY, sources: [PRIMARY], dictionary: new Set(["mobbing"]) });
    const { quote_id: id, kind } = db.prepare("SELECT quote_id, kind FROM quote_origins WHERE kind = 'zotero-note' LIMIT 1").get() as { quote_id: number; kind: string };
    db.prepare("UPDATE quotes SET status = 'verified', text = 'The book’s own words.', flags = '[\"anchor_lost\"]' WHERE id = ?").run(id);
    db.prepare("UPDATE quote_origins SET raw = 'an older version' WHERE quote_id = ? AND kind = ?").run(id, kind);
    importWithSite(db, { drupal, primary: PRIMARY, sources: [PRIMARY], dictionary: new Set(["mobbing"]) });
    expect(db.prepare("SELECT status, text, flags FROM quotes WHERE id = ?").get(id)).toEqual({ status: "verified", text: "The book’s own words.", flags: '["anchor_lost"]' });
    expect(db.prepare("SELECT reason FROM history WHERE quote_id = ? AND kind = 'source_changed'").pluck().get(id)).toMatch(/checked against its book/);
  });

  it("stops rather than reading the same page forever when corpus-mcp ignores since", async () => {
    corpus.changes = [change(1, 9999, "stored")];
    corpus.anchorChanges = async () => ({ log: "log-1", changes: [change(1, 9999, "stored")], last: 1 });
    await expect(followAnchors(db, corpus)).rejects.toThrow(/stopped following/);
  });

  it("reads from the start again when corpus-mcp's change log is a new one", async () => {
    const id = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options())).id;
    corpus.changes = [change(1, id, "orphaned")];
    await followAnchors(db, corpus);
    corpus.log = "log-2";
    corpus.changes = [change(1, id, "found", kept(id))];
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 1, found: 1, from: 0, to: 1 });
    expect(flags(id)).toEqual([]);
  });
});

describe("the reader's routes for corpus-mcp", () => {
  const serve = async () => {
    const server = http.createServer((req, res) => void handleCorpusQuotes(db, { writer: () => db, corpus, primary: PRIMARY }, req, res, new URL(req.url ?? "/", "http://x")));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return { base: `http://127.0.0.1:${port}/api/corpus/quotes`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  };
  const post = (base: string, body: unknown, type = "application/json") => fetch(base, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });

  it("saves a selection as add_quote does, and lists a book's quotes with flags and anchors", async () => {
    const s = await serve();
    try {
      const made = await post(s.base, { work: "main:42", text: "It begins when an individual becomes the target", page: "40", tags: ["mobbing"], request_id: "reader-1", by: "jo@example.org" });
      expect(made.status).toBe(201);
      const answer = (await made.json()) as { saved: boolean; book: Book; quote: { id: number; status: string } };
      expect(answer).toMatchObject({ saved: true, book: { book_id: "main:42" }, quote: { status: "verified" } });
      const id = answer.quote.id;
      expect(db.prepare("SELECT created_by FROM quotes WHERE id = ?").pluck().get(id)).toBe("corpus-mcp:jo@example.org");
      expect((await post(s.base, { work: "main:42", text: "It begins when an individual becomes the target", request_id: "reader-1" })).status).toBe(200);
      const numbered = await post(s.base, { work: mobbingBook.calibre_uuid, text: "disrespectful behavior", page: 40, comment: null, tags: ["mobbing"], request_id: "reader-2", by: null });
      expect(numbered.status).toBe(201);
      expect(corpus.verified.at(-1)).toMatchObject({ book: mobbingBook.calibre_uuid, file_page: 40 });

      db.prepare(`UPDATE quotes SET flags = '["anchor_lost"]' WHERE id = ?`).run(id);
      for (const key of [mobbingBook.calibre_uuid, "main:42"]) {
        const listed = (await (await fetch(`${s.base}?book=${encodeURIComponent(key)}`)).json()) as { quotes: Record<string, unknown>[] };
        expect(listed.quotes.filter((q) => q.id === id)).toEqual([expect.objectContaining({
          id, kind: "quote", text: "It begins when an individual becomes the target", tags: ["mobbing"], status: "verified", flags: ["anchor_lost"],
          anchor: expect.objectContaining({ calibre_uuid: mobbingBook.calibre_uuid }), admin_path: `/admin/quotes/${id}`,
        })]);
      }
      expect(((await (await fetch(`${s.base}?book=main:7`)).json()) as { quotes: unknown[] }).quotes).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("answers a miss with the closest passages, and a bad request with what's wrong", async () => {
    const s = await serve();
    try {
      const miss = await post(s.base, { work: "main:42", text: "Words this book doesn't have" });
      expect(miss.status).toBe(422);
      expect(await miss.json()).toMatchObject({ error: "no-match", message: "Not found in Mobbing (main:42). Nothing was saved.", closest: [expect.objectContaining({ page: 40 })], book: { book_id: "main:42" } });
      await rejects(addQuote(db, { work: "main:42", text: "Words this book doesn't have" }, options()), /The closest passages: \[/);
      expect((await post(s.base, { text: "no work" })).status).toBe(400);
      expect((await post(s.base, { work: "main:42", text: "x", tags: "one" })).status).toBe(400);
      expect((await post(s.base, { work: "main:42", text: "x", page: 0 })).status).toBe(400);
      expect((await post(s.base, { work: "main:42", text: "x" }, "text/plain")).status).toBe(415);
      expect((await fetch(s.base, { method: "DELETE" })).status).toBe(405);
      corpus.verify = async () => { throw new CorpusError(0, "corpus-mcp unreachable"); };
      expect((await post(s.base, { work: "main:42", text: "anything" })).status).toBe(502);
    } finally {
      await s.close();
    }
  });
});

describe("EPUB chapters and works not in Zotero", () => {
  const SECTION = "Part Two › 7 Watching Work › 7.2 The Glass Office";
  /** corpus-mcp's answer for an EPUB: no page, a section. */
  const epub = (section: string | null = SECTION) => {
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: null, page_label: null, section,
      anchor: { calibre_uuid: unfiledBook.calibre_uuid, sha256: "abc", start_page: 80, start_offset: 0, text: r.text, section }, book: unfiledBook });
  };

  it("reads a chapter from corpus-mcp's section path", () => {
    expect(chapterLocator(SECTION)).toBe("7.2");
    expect(chapterLocator("Part One › Chapter 1: If We Succeed")).toBe("1");
    expect(chapterLocator("1. If We Succeed › The Gorilla Problem")).toBe("1");
    expect(chapterLocator("CHAPTER SEVEN")).toBe("7");
    expect(chapterLocator("part one - TEACHINGS ON HEALING › Seven - Reconciliation › When We've Hurt Other People")).toBe("7");
    expect(chapterLocator("Three: Breathing")).toBe("3");
    expect(chapterLocator("One Day in the Life")).toBe("One Day in the Life");
    expect(chapterLocator("Chapter IV › Notes")).toBe("IV");
    expect(chapterLocator("Part One › Introduction:")).toBe("Introduction");
    expect(chapterLocator("1984 and After")).toBe("1984 and After");
    expect(chapterLocator("7 Epilogue:\u200b Digital Roads › 7.\u200b2 The Chinese Panopticon")).toBe("7.2");
    expect(chapterLocator(null)).toBeNull();
  });

  it("reads a chapter or section locator from a section path for a source with no printed pages", async () => {
    const { structuralLocator, parseLocator } = await import("../src/queries.js");
    expect(structuralLocator("Part Two › 7 Watching Work › 7.2 The Glass Office")).toEqual({ kind: "section", value: "7.2" });
    expect(structuralLocator("7 Watching › The Glass Office")).toEqual({ kind: "chapter", value: "7" });
    expect(structuralLocator("Chapter IV: Ends")).toEqual({ kind: "chapter", value: "IV" });
    expect(structuralLocator("Chapter 7.2 Odd")).toEqual({ kind: "chapter", value: "7.2" });
    expect(structuralLocator("Part One › Section 3 Scope")).toEqual({ kind: "section", value: "3" });
    expect(structuralLocator("Part One › Introduction")).toEqual({ kind: "section", value: "Introduction" });
    expect(structuralLocator("Seven - Reconciliation")).toEqual({ kind: "chapter", value: "7" });
    // Numbers in words past twenty, hyphenated or not (Winnicott on the Child, quote 986).
    expect(structuralLocator("Part Three › Twenty-Two: The Mother’s Contribution to Society")).toEqual({ kind: "chapter", value: "22" });
    expect(structuralLocator("Thirty One - Endings")).toEqual({ kind: "chapter", value: "31" });
    expect(structuralLocator("Chapter Twenty-Two")).toEqual({ kind: "chapter", value: "22" });
    expect(structuralLocator("Chapter Twenty Questions")).toEqual({ kind: "chapter", value: "20" });
    expect(structuralLocator("Chapter Seven Reconciliation")).toEqual({ kind: "chapter", value: "7" });
    expect(structuralLocator("Section Forty")).toEqual({ kind: "section", value: "40" });
    expect(structuralLocator("Part Twenty-One")).toEqual({ kind: "section", value: "21" });
    // Words that aren't a number stay a title.
    expect(structuralLocator("One Day in the Life")).toEqual({ kind: "section", value: "One Day in the Life" });
    expect(structuralLocator("Twenty Questions: A Game")).toEqual({ kind: "section", value: "Twenty Questions: A Game" });
    expect(structuralLocator("Ninety-Ten: Odd")).toEqual({ kind: "section", value: "Ninety-Ten: Odd" });
    expect(structuralLocator("7.\u200b2 The Chinese Panopticon")).toEqual({ kind: "section", value: "7.2" });
    expect(structuralLocator(null)).toBeNull();
    // A title that is a file name is no place to cite (Sibley's PDF outline, readings-mcp): the heading above it is, or nothing.
    expect(structuralLocator("On Political Obligation and Civil Disobedience › tmp.1613509527.pdf.fH3ur")).toEqual({ kind: "section", value: "On Political Obligation and Civil Disobedience" });
    expect(structuralLocator("tmp.1613509527.pdf.fH3ur")).toBeNull();
    expect(structuralLocator("Sibley 1965.pdf")).toBeNull();
    expect(structuralLocator("A › ~$tmp_draft › 3 Scope")).toEqual({ kind: "chapter", value: "3" });
    expect(structuralLocator("Reading the .pdf files")).toEqual({ kind: "section", value: "Reading the .pdf files" });
    expect(parseLocator("sec. Introduction")).toEqual({ kind: "section", value: "Introduction" });
    expect(parseLocator("§ 4")).toEqual({ kind: "section", value: "4" });
    expect(parseLocator("para. 12")).toEqual({ kind: "paragraph", value: "12" });
    expect(parseLocator("chap. 3")).toEqual({ kind: "chapter", value: "3" });
    expect(parseLocator("pp. 44-45")).toEqual({ kind: "page", value: "44-45" });
  });

  it("keeps an EPUB quote's numbered section as its locator, and cites it by section", async () => {
    epub();
    const r = await addQuote(db, { work: "main:7", text: "Work is a story" }, options());
    const q = saved(r);
    expect(q).toMatchObject({ status: "verified", locator: "sec. 7.2", flags: [] });
    expect(db.prepare("SELECT locator_kind, locator, comment FROM quotes WHERE id = ?").get(q.id)).toEqual({ locator_kind: "section", locator: "7.2", comment: `Section: ${SECTION}` });
    const c = citeQuote(db, q.id);
    expect(c).toMatchObject({ locator: { label: "section", locator: "7.2" }, locator_text: "sec. 7.2", position: { section: SECTION } });
    expect(c.warnings.join(" ")).not.toMatch(/no page/);
    expect(searchQuotes(db, { flag: "no_locator", status: "any" }).quotes.map((x) => x.id)).not.toContain(q.id);
  });

  it("cites an unnumbered heading as a section, bracketed for Pandoc", async () => {
    epub("Introduction");
    unfiledBook.citekey = "roe2020unfiled";
    try {
      const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
      expect(citeQuote(db, id)).toMatchObject({ locator_text: "sec. Introduction", pandoc: "[@roe2020unfiled, {sec. Introduction}]" });
    } finally {
      unfiledBook.citekey = null;
    }
  });

  it("cites a Calibre book not in Zotero by corpus-mcp's citekey, and says the work isn't filed", async () => {
    epub();
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    // No citekey anywhere yet: no Pandoc citation, and no word of the old site.
    let c = citeQuote(db, id);
    expect(c).toMatchObject({ citekey: null, pandoc: null, csl: { title: "An Unfiled Ebook", author: [{ family: "Roe", given: "Richard" }] } });
    expect(String((c.csl as { id: string }).id)).toMatch(/^work-\d+$/);
    expect(c.warnings.join(" ")).toMatch(/isn't filed in Zotero yet and has no citekey.*Calibre book's metadata.*cite_passage \(book main:7\)/);
    expect(c.warnings.join(" ")).not.toMatch(/old site/);

    // The feed proposes one: cited by it, and the warning says it's only proposed.
    const feed = (books: Book[], etag = '"e1"') => {
      corpus.booksFeed = async (since?: string) => (since === etag ? null : { etag, books });
    };
    feed([mobbingBook, { ...unfiledBook, proposed_citekey: "roe2020unfiled" }]);
    expect(await refreshCalibreBooks(db, corpus)).toMatchObject({ books: 1, updated: 1 });
    c = citeQuote(db, id);
    expect(c).toMatchObject({ citekey: "roe2020unfiled", pandoc: "[@roe2020unfiled, sec. 7.2]", csl: { id: "roe2020unfiled" } });
    expect(c.warnings.join(" ")).toMatch(/isn't filed in Zotero yet.*proposes/);
    // Unchanged since: one short request, nothing written.
    expect(await refreshCalibreBooks(db, corpus)).toMatchObject({ updated: 0, unchanged: true });

    // Pinned since: that key, no longer "proposed".
    feed([{ ...unfiledBook, citekey: "roe2020story", citekey_source: "pinned", proposed_citekey: "roe2020unfiled" }], '"e2"');
    await refreshCalibreBooks(db, corpus);
    c = citeQuote(db, id);
    expect(c).toMatchObject({ citekey: "roe2020story", pandoc: "[@roe2020story, sec. 7.2]" });
    expect(c.warnings.join(" ")).toMatch(/isn't filed in Zotero yet\. The citekey is the one corpus-mcp has/);
  });

  it("follows a correction to an unfiled book's details in Calibre, and keeps what the book no longer says", async () => {
    epub();
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    const work = db.prepare("SELECT work_id FROM quotes WHERE id = ?").pluck().get(id) as number;
    const details = () => db.prepare("SELECT title, authors, year FROM works WHERE id = ?").get(work);
    const was = details();
    const feed = (book: Partial<Book> | null) => { corpus.booksFeed = async () => book && { etag: '"c1"', books: [{ ...unfiledBook, ...book }] }; };
    feed({ authors: ["Rowe, Richard"] });
    expect((await refreshCalibreBooks(db, corpus)).corrected).toEqual([{ work, title: "An Unfiled Ebook", changed: ["authors"] }]);
    expect(details()).toEqual({ ...was as object, authors: '["Rowe, Richard"]' });
    expect(citeQuote(db, id).csl).toMatchObject({ author: [{ family: "Rowe", given: "Richard" }] });
    expect(getQuote(db, id).work).toMatchObject({ authors: ["Rowe, Richard"] });

    // The book kept from an earlier import is enough: an unchanged feed isn't sent again.
    db.prepare("UPDATE works SET authors = '[\"Roe, Richard\"]' WHERE id = ?").run(work);
    feed(null);
    expect((await refreshCalibreBooks(db, corpus)).corrected).toHaveLength(1);
    expect((await refreshCalibreBooks(db, corpus)).corrected).toEqual([]);

    feed({ title: "", authors: [], year: 2021 });
    expect((await refreshCalibreBooks(db, corpus)).corrected).toEqual([{ work, title: "An Unfiled Ebook", changed: ["year"] }]);
    expect(details()).toEqual({ title: "An Unfiled Ebook", authors: '["Rowe, Richard"]', year: "2021" });

    // The old site's record of a work isn't Calibre's to change.
    db.prepare("INSERT INTO work_origins (kind, ref, work_id) VALUES ('drupal', '77', ?)").run(work);
    feed({ authors: ["Someone Else"] });
    expect((await refreshCalibreBooks(db, corpus)).corrected).toEqual([]);
  });

  it("finds a refreshed book whatever case corpus-mcp spells its UUID in", async () => {
    epub();
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    corpus.booksFeed = async () => ({ etag: '"e3"', books: [{ ...unfiledBook, calibre_uuid: unfiledBook.calibre_uuid.toUpperCase(), citekey: "roe2020story" }] });
    expect(await refreshCalibreBooks(db, corpus)).toMatchObject({ updated: 1 });
    expect(citeQuote(db, id)).toMatchObject({ citekey: "roe2020story", pandoc: "[@roe2020story, sec. 7.2]" });
    expect(db.prepare("SELECT calibre_uuid FROM calibre_books").pluck().all()).toEqual([unfiledBook.calibre_uuid]);
  });

  it("cites by the citekey corpus-mcp named when the quote was saved, before the feed is read", async () => {
    epub();
    unfiledBook.citekey = "roe2020unfiled";
    try {
      const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
      expect(citeQuote(db, id)).toMatchObject({ citekey: "roe2020unfiled", pandoc: "[@roe2020unfiled, sec. 7.2]" });
    } finally {
      unfiledBook.citekey = null;
    }
  });

  it("gives EPUB quotes saved before chapters their chapter, after a dry run", async () => {
    epub();
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    const page = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual" }, options())).id;
    // As the earlier add_quote left it.
    db.prepare("UPDATE quotes SET locator_kind = 'none', locator = NULL, flags = '[\"no_locator\"]' WHERE id = ?").run(id);
    const dry = fillChapterLocators(db);
    expect(dry).toEqual([{ id, section: SECTION, from: null, locator: "chap. 7.2", comment_section: true }]);
    expect(citeQuote(db, id).locator).toBeNull();
    expect(fillChapterLocators(db, { apply: true, ids: [page] })).toEqual([]);
    expect(fillChapterLocators(db, { apply: true, actor: "authoring" })).toHaveLength(1);
    expect(citeQuote(db, id)).toMatchObject({ locator: { label: "chapter", locator: "7.2" } });
    expect(saved({ quote: (await import("../src/queries.js")).getQuote(db, id) }).flags).toEqual([]);
    expect(db.prepare("SELECT kind, actor, after FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").get(id)).toEqual({ kind: "locator", actor: "authoring", after: '{"locator":"chap. 7.2"}' });
    expect(fillChapterLocators(db)).toEqual([]);
  });

  it("corrects a chapter locator it read wrongly, and leaves a person's alone", async () => {
    epub();
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    const other = saved(await addQuote(db, { work: "main:7", text: "a story we tell ourselves" }, options())).id;
    // As the zero-width space in "7.\u200b2" left them, before section locators: the parent chapter.
    db.prepare("UPDATE quotes SET locator_kind = 'chapter', locator = '7' WHERE id IN (?, ?)").run(id, other);
    db.prepare("UPDATE quotes SET edited = 1 WHERE id = ?").run(other);
    expect(fillChapterLocators(db)).toEqual([{ id, section: SECTION, from: "chap. 7", locator: "chap. 7.2", comment_section: true }]);
    fillChapterLocators(db, { apply: true, actor: "authoring" });
    expect(citeQuote(db, id).locator_text).toBe("chap. 7.2");
    expect(citeQuote(db, other).locator_text).toBe("chap. 7");
    expect(db.prepare("SELECT before, after FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").get(id)).toEqual({ before: '{"locator":"chap. 7"}', after: '{"locator":"chap. 7.2"}' });
    expect(fillChapterLocators(db)).toEqual([]);
  });

  it("takes a section corpus-mcp corrected by re-anchoring, in cite_quote and the chapter fix-up", async () => {
    const WRONG = "part one - TEACHINGS ON HEALING › Seven - Reconciliation › What Prevents Us from Being Happy?";
    const RIGHT = "part one - TEACHINGS ON HEALING › Seven - Reconciliation › When We've Hurt Other People";
    epub(WRONG);
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    // As the old chapterLocator left it: the deepest title, before it read "Seven - Reconciliation".
    db.prepare("UPDATE quotes SET locator = 'What Prevents Us from Being Happy?' WHERE id = ?").run(id);
    // corpus-mcp re-anchored with the heading in effect at the passage's offset; followAnchors kept the new anchor.
    const o = db.prepare("SELECT rowid, raw FROM quote_origins WHERE quote_id = ? AND kind = 'agent'").get(id) as { rowid: number; raw: string };
    const raw = JSON.parse(o.raw);
    db.prepare("UPDATE quote_origins SET raw = ? WHERE rowid = ?").run(JSON.stringify({ ...raw, anchor: { ...raw.anchor, section: RIGHT } }), o.rowid);
    expect(citeQuote(db, id).position).toMatchObject({ section: RIGHT, file_page: 81 });
    expect(fillChapterLocators(db)).toEqual([{ id, section: RIGHT, from: "chap. What Prevents Us from Being Happy?", locator: "chap. 7", comment_section: false }]);
    fillChapterLocators(db, { apply: true });
    expect(citeQuote(db, id)).toMatchObject({ locator_text: "chap. 7", locator: { label: "chapter", locator: "7" } });
  });

  it("splits a Calibre author into family and given names", () => {
    expect(calibreAuthor("Stuart Russell")).toEqual({ family: "Russell", given: "Stuart" });
    expect(calibreAuthor("Ursula K. Le Guin")).toEqual({ family: "Le Guin", given: "Ursula K." });
    expect(calibreAuthor("Ludwig van Beethoven")).toEqual({ family: "van Beethoven", given: "Ludwig" });
    expect(calibreAuthor("Roe, Richard")).toEqual({ family: "Roe", given: "Richard" });
    expect(calibreAuthor("Plato")).toEqual({ literal: "Plato" });
  });
});

describe("printed pages", () => {
  it("keeps corpus-mcp's printed page, not the file's page the agent named", async () => {
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: "p. 392", page_label: "392", section: "Chapter 20",
      anchor: { calibre_uuid: mobbingBook.calibre_uuid, sha256: "abc", start_page: 421, start_offset: 0, page_label: "392", end_page_label: "392", text: r.text }, book: mobbingBook });
    const q = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual", page: "422" }, options()));
    expect(q.locator).toBe("p. 392");
  });

  it("moves a verified quote to its anchor's printed page, after a dry run, and leaves a person's edit alone", async () => {
    const id = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual" }, options())).id;
    const other = saved(await addQuote(db, { work: "main:42", text: "disrespectful behavior" }, options())).id;
    // Saved at the file's page; corpus-mcp's anchor (as followAnchors keeps it) has the printed one.
    const relabel = (quote: number, label: string, end = label) => {
      const o = db.prepare("SELECT rowid, raw FROM quote_origins WHERE quote_id = ?").get(quote) as { rowid: number; raw: string };
      const raw = JSON.parse(o.raw);
      db.prepare("UPDATE quote_origins SET raw = ? WHERE rowid = ?").run(JSON.stringify({ ...raw, anchor: { ...raw.anchor, page_label: label, end_page_label: end } }), o.rowid);
    };
    db.prepare("UPDATE quotes SET locator = '422' WHERE id = ?").run(id);
    relabel(id, "392");
    db.prepare("UPDATE quotes SET locator = '41', edited = 1 WHERE id = ?").run(other);
    relabel(other, "40", "41");
    expect(await fillPageLocators(db, null)).toEqual([{ id, from: "422", to: "392", edited: false, source: "anchor" }, { id: other, from: "41", to: "40–41", edited: true, source: "anchor" }]);
    expect(citeQuote(db, id).locator_text).toBe("p. 422");
    await fillPageLocators(db, null, { apply: true, actor: "authoring" });
    expect(citeQuote(db, id)).toMatchObject({ locator_text: "p. 392", locator: { label: "page", locator: "392" } });
    expect(citeQuote(db, other).locator_text).toBe("p. 41");
    expect(db.prepare("SELECT kind, before, after FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").get(id)).toEqual({ kind: "locator", before: '{"locator":"p. 422"}', after: '{"locator":"p. 392"}' });
    expect((await fillPageLocators(db, null)).filter((f) => !f.edited)).toEqual([]);
  });

  it("asks corpus-mcp for the page the passage is on now, when the stored anchor still has the old label", async () => {
    const id = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual" }, options())).id;
    // Saved when the book's labels said 422; a re-index relabelled the page without re-anchoring.
    db.prepare("UPDATE quotes SET locator = '422' WHERE id = ?").run(id);
    const o = db.prepare("SELECT rowid, raw FROM quote_origins WHERE quote_id = ?").get(id) as { rowid: number; raw: string };
    const raw = JSON.parse(o.raw);
    db.prepare("UPDATE quote_origins SET raw = ? WHERE rowid = ?").run(JSON.stringify({ ...raw, anchor: { ...raw.anchor, page_label: "422", end_page_label: "422" } }), o.rowid);
    expect(await fillPageLocators(db, null)).toEqual([]);
    const asked: { book: string; text: string; file_page?: number }[] = [];
    corpus.verify = async (r) => {
      asked.push(r);
      return { match: true, exact: true, text: r.text, locator: "p. 392", page_label: "392", section: null,
        anchor: { calibre_uuid: mobbingBook.calibre_uuid, text: r.text, page_label: "392", end_page_label: "392" }, book: mobbingBook };
    };
    expect(await fillPageLocators(db, corpus)).toEqual([{ id, from: "422", to: "392", edited: false, source: "corpus" }]);
    expect(asked).toEqual([{ book: mobbingBook.calibre_uuid, text: raw.anchor.text, file_page: raw.anchor.start_page + 1 }]);
    // corpus-mcp unreachable: the stored anchor, which agrees with the quote.
    corpus.verify = async () => { throw new CorpusError(0, "unreachable"); };
    expect(await fillPageLocators(db, corpus)).toEqual([]);
  });
});

describe("file_page and page_label", () => {
  const TEXT = "It begins when an individual becomes the target";
  const count = () => db.prepare("SELECT COUNT(*) FROM quotes").pluck().get() as number;
  const mismatch = async (p: Promise<unknown>) => {
    const error = await p.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ToolError);
    return error as ToolError;
  };

  it("checks a page_label against the passage found, without starting the search there, and answers with both names", async () => {
    const r = await addQuote(db, { work: "main:42", text: TEXT, page_label: "40" }, options());
    expect(r).toMatchObject({ saved: true, status: "verified", position: { section: "Chapter 1", page_label: "40", file_page: 40 } });
    expect(corpus.verified).toEqual([{ book: "main:42", text: TEXT }]);
    const id = saved(r).id;
    expect(citeQuote(db, id)).toMatchObject({ position: { section: "Chapter 1", page_label: "40", file_page: 40 }, locator_text: "p. 40" });
    // A range that covers the page found agrees with it.
    expect(await addQuote(db, { work: "main:42", text: "disrespectful behavior", page_label: "pp. 39-41" }, options())).toMatchObject({ saved: true });
  });

  it("starts the search at file_page, and saves when file_page and page_label agree with the passage", async () => {
    const r = await addQuote(db, { work: "main:42", text: TEXT, file_page: 40, page_label: "40" }, options());
    expect(r).toMatchObject({ saved: true, position: { page_label: "40", file_page: 40 } });
    expect(corpus.verified).toEqual([{ book: "main:42", text: TEXT, file_page: 40 }]);
    // A retry answers with the stored position too, by request id or by the same words.
    const position = { section: "Chapter 1", page_label: "40", file_page: 40 };
    expect(await addQuote(db, { work: "main:42", text: TEXT, file_page: 40 }, options())).toMatchObject({ saved: false, position });
  });

  it("answers an idempotent retry with the position", async () => {
    const position = { section: "Chapter 1", page_label: "40", file_page: 40 };
    await addQuote(db, { work: "main:42", text: TEXT, request_id: "r-1" }, options());
    expect(await addQuote(db, { work: "main:42", text: TEXT, request_id: "r-1" }, options())).toMatchObject({ saved: false, book: { book_id: "main:42" }, position });
  });

  it("saves at the passage found when the anchor doesn't say which file pages it spans", async () => {
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: "p. 40", page_label: "40", section: null,
      anchor: { calibre_uuid: mobbingBook.calibre_uuid, sha256: "abc", start_offset: 0, text: r.text }, book: mobbingBook });
    expect(await addQuote(db, { work: "main:42", text: TEXT, file_page: 40 }, options())).toMatchObject({ saved: true, quote: { locator: "p. 40" } });
  });

  it("saves a file_page off from the passage with a warning, and still refuses a disagreeing page_label from a server without label_source", async () => {
    const before = count();
    // Without label_source, a page_label may be a file position: a disagreement can't be settled, so it is refused as before.
    const label = await mismatch(addQuote(db, { work: "main:42", text: TEXT, page_label: "392" }, options()));
    expect(label.message).toMatch(/found the passage in Mobbing \(main:42\) at file_page 40 and page_label "40", but page_label "392" was given\. Nothing was saved\./);
    expect(label.data).toMatchObject({ error: "page-mismatch", given: { page_label: "392" }, found: { file_page: 40, page_label: "40" } });
    expect(count()).toBe(before);
    // A file_page is only where the search starts: the passage is saved where it was found.
    const off = await addQuote(db, { work: "main:42", text: TEXT, file_page: 41 }, options());
    expect(off).toMatchObject({ saved: true, quote: { locator: "p. 40" }, position: { file_page: 40 } });
    expect((off.warnings as string[]).join(" ")).toMatch(/found on file_page 40 \(hint was file_page 41\); saved at file_page 40/);
  });

  it("saves a page_label given for a book with no printed pages, by its section, with a warning", async () => {
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: null, page_label: null, section: "7.2 The Glass Office",
      anchor: { calibre_uuid: unfiledBook.calibre_uuid, sha256: "abc", start_page: 80, start_offset: 0, text: r.text }, book: unfiledBook });
    const r = await addQuote(db, { work: "main:7", text: "Work is a story", page_label: "392" }, options());
    expect(r).toMatchObject({ saved: true, quote: { locator: "sec. 7.2", flags: [] }, position: { page_label: null, file_page: 81, section: "7.2 The Glass Office" } });
    expect((r.warnings as string[]).join(" ")).toMatch(/no printed page numbers, so page_label "392" was not used; located as sec\. 7\.2/);
  });

  it("keeps the deprecated page as it was: the printed page, a starting point, and not checked", async () => {
    // The agent's 422 was the file's page; the printed page corpus-mcp has, 392, is kept.
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: "p. 392", page_label: "392", section: null,
      anchor: { calibre_uuid: mobbingBook.calibre_uuid, sha256: "abc", start_page: 421, start_offset: 0, page_label: "392", text: r.text }, book: mobbingBook });
    const r = await addQuote(db, { work: "main:42", text: TEXT, page: "422" }, options());
    expect(r).toMatchObject({ saved: true, position: { page_label: "392", file_page: 422 }, quote: { locator: "p. 392" } });
    await rejects(addQuote(db, { work: "main:42", text: "disrespectful behavior", page: "392", page_label: "391" }, options()), /page \(deprecated; it means page_label here\) is "392" but page_label is "391"/);
    await rejects(addQuote(db, { work: "main:42", text: TEXT, file_page: 0 }, options()), /file_page is a position in the book's file from 1/);
  });

  it("saves a paper book's quote with its page_label, and says file_page wasn't used", async () => {
    const work = db.prepare("SELECT id FROM works WHERE title = 'A Book Nobody Filed'").pluck().get() as number;
    const r = await addQuote(db, { work: `quote:${work}`, text: "Dignity is not negotiable.", page_label: "12", file_page: 30 }, options());
    expect(saved(r)).toMatchObject({ status: "transcribed", locator: "p. 12" });
    expect(r).not.toHaveProperty("position");
    expect((r.warnings as string[]).join(" ")).toMatch(/file_page wasn't used/);
  });

  it("gives get_quote's text exactly as cite_quote's quote", async () => {
    corpus.books.set("main:7", { book: unfiledBook, text: "Work is a story\nwe tell “ourselves.”\n\n  And then it ends." });
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story we tell \"ourselves.\" And then it ends." }, options())).id;
    expect(getQuote(db, id).text).toBe(citeQuote(db, id).quote);
    for (const q of db.prepare("SELECT id FROM quotes WHERE kind = 'quote'").pluck().all() as number[]) expect(getQuote(db, q).text).toBe(citeQuote(db, q).quote);
  });

  it("takes file_page and page_label on the reader's route, with page as file_page", async () => {
    const server = http.createServer((req, res) => void handleCorpusQuotes(db, { writer: () => db, corpus, primary: PRIMARY }, req, res, new URL(req.url ?? "/", "http://x")));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/corpus/quotes`;
    const post = (body: unknown) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const made = await post({ work: "main:42", text: TEXT, file_page: 40, page_label: "40" });
      expect(made.status).toBe(201);
      expect(await made.json()).toMatchObject({ position: { file_page: 40, page_label: "40" } });
      expect(corpus.verified.at(-1)).toEqual({ book: "main:42", text: TEXT, file_page: 40 });
      const off = await post({ work: "main:42", text: "disrespectful behavior", page_label: "392" });
      expect(off.status).toBe(422);
      expect(await off.json()).toMatchObject({ error: "page-mismatch", given: { page_label: "392" }, found: { file_page: 40, page_label: "40" }, message: expect.stringMatching(/Nothing was saved/) });
      const both = await post({ work: "main:42", text: "disrespectful behavior", page: 40, file_page: 41 });
      expect(both.status).toBe(422);
      expect(await both.json()).toMatchObject({ error: "page-mismatch", message: expect.stringMatching(/page \(deprecated; it means file_page here\) is 40 but file_page is 41/) });
      expect((await post({ work: "main:42", text: "x", file_page: "forty" })).status).toBe(400);
      expect((await post({ work: "main:42", text: "disrespectful behavior", page: "40" })).status).toBe(201);
      expect(corpus.verified.at(-1)).toEqual({ book: "main:42", text: "disrespectful behavior", file_page: 40 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("one book, one work, before and after it's filed", () => {
  const filed: Book = { ...unfiledBook, citekey: "roe2020unfiled", zotero: { library: PRIMARY, key: "UNFD0001" } };
  const fileIt = () => {
    db.prepare("INSERT INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, 'UNFD0001', 1, 'book', NULL, 0, ?)").run(PRIMARY, JSON.stringify({
      itemType: "book", title: "An Unfiled Ebook", date: "2020", extra: "Citation Key: roe2020unfiled", creators: [{ creatorType: "author", lastName: "Roe", firstName: "Richard" }],
    }));
  };
  const workOf = (id: number) => db.prepare("SELECT work_id FROM quotes WHERE id = ?").pluck().get(id) as number;

  it("moves the quotes saved before filing to the filed work when add_quote next sees the match", async () => {
    const early = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    const before = workOf(early);
    expect(db.prepare("SELECT match FROM works WHERE id = ?").pluck().get(before)).toBe("unmatched");

    // Filed and pinned: corpus-mcp now names the Zotero item with the book.
    fileIt();
    for (const key of ["main:7", unfiledBook.calibre_uuid]) corpus.books.set(key, { book: filed, text: "Work is a story we tell ourselves." });
    const late = saved(await addQuote(db, { work: "main:7", text: "we tell ourselves" }, options())).id;
    const after = workOf(late);
    expect(after).not.toBe(before);
    expect(workOf(early)).toBe(after);
    expect(db.prepare("SELECT COUNT(*) FROM works WHERE id = ?").pluck().get(before)).toBe(0);
    expect(db.prepare("SELECT kind, actor FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").get(early)).toEqual({ kind: "work_matched", actor: "add_quote" });
    // Cited from Zotero now, and the old key still names the work.
    const c = citeQuote(db, early);
    expect(c).toMatchObject({ citekey: "roe2020unfiled" });
    expect(c.warnings.join(" ")).not.toMatch(/isn't filed/);
    expect(saved(await addQuote(db, { work: `quote:${before}`, text: "Work is a story we tell" }, options())).work?.id).toBe(after);
  });

  it("finds the earlier work whatever case either side spells the Calibre UUID in", async () => {
    const early = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    const before = workOf(early);
    db.prepare("UPDATE work_origins SET ref = upper(ref) WHERE kind = 'calibre'").run();
    fileIt();
    corpus.books.set("main:7", { book: { ...filed, calibre_uuid: unfiledBook.calibre_uuid.toLowerCase() }, text: "Work is a story we tell ourselves." });
    const late = saved(await addQuote(db, { work: "main:7", text: "we tell ourselves" }, options())).id;
    expect(workOf(early)).toBe(workOf(late));
    expect(db.prepare("SELECT COUNT(*) FROM works WHERE id = ?").pluck().get(before)).toBe(0);
  });

  it("moves them after an import once corpus-mcp's feed shows the match, waiting for the mirror to have the item", async () => {
    const early = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    const before = workOf(early);
    corpus.booksFeed = async () => ({ etag: '"f1"', books: [filed] });
    // corpus-mcp has matched it, but the mirror hasn't synced the item: nothing moves yet.
    expect(await refreshCalibreBooks(db, corpus)).toMatchObject({ updated: 1, folded: [] });
    expect(workOf(early)).toBe(before);
    fileIt();
    corpus.booksFeed = async () => null;
    const r = await refreshCalibreBooks(db, corpus);
    expect(r.folded).toEqual([expect.objectContaining({ work: before, from: "unmatched", to: "zotero UNFD0001", quotes: 1 })]);
    expect(workOf(early)).toBe(r.folded[0]!.into);
    expect(db.prepare("SELECT work_id FROM work_origins WHERE kind = 'work' AND ref = ?").pluck().get(String(before))).toBe(r.folded[0]!.into);
  });
});

describe("add_quote's other fields and retries", () => {
  it("saves a chapter author for a chapter in an edited volume", async () => {
    const q = saved(await addQuote(db, { work: "main:7", text: "Work is a story", chapter_author: " Dewandre, Nicole " }, options()));
    expect(getQuote(db, q.id).chapter_author).toBe("Dewandre, Nicole");
    expect(citeQuote(db, q.id).note).toMatch(/by Dewandre, Nicole/);
  });

  it("tries verify once more when corpus-mcp doesn't answer, and not when it answers with an error", async () => {
    const { corpusClient } = await import("../src/capture.js");
    const calls: string[] = [];
    let failures = 1;
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      if (failures-- > 0) throw new Error("The operation was aborted due to timeout");
      return new Response(JSON.stringify({ match: false, closest: [], book: unfiledBook }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const client = corpusClient({ baseUrl: "http://corpus.test", retryDelayMs: 1, fetchImpl });
    expect(await client.verify({ book: "main:7", text: "x" })).toMatchObject({ match: false });
    expect(calls).toHaveLength(2);

    const answered = corpusClient({ baseUrl: "http://corpus.test", retryDelayMs: 1, fetchImpl: (async () => {
      calls.push("error");
      return new Response(JSON.stringify({ error: "no-book" }), { status: 404 });
    }) as unknown as typeof fetch });
    calls.length = 0;
    await expect(answered.verify({ book: "main:9", text: "x" })).rejects.toThrow(/404/);
    expect(calls).toEqual(["error"]);
  });
});

describe("pages relabelled and letters restored in corpus-mcp", () => {
  const anchorChange = (seq: number, quote_id: number, anchor: Record<string, unknown>): AnchorChange => ({ seq, quote_id, kind: "reanchored", status: "verified", anchor, at: "2026-11-22T00:00:00Z" });
  const atFilePage = (label: string) => {
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: `p. ${label}`, page_label: label, section: null,
      anchor: { calibre_uuid: unfiledBook.calibre_uuid, sha256: "abc", start_page: 16, start_offset: 0, page_label: label, end_page_label: label, text: r.text, prefix: "", suffix: "" }, book: unfiledBook });
  };
  const anchorOf = (id: number) => JSON.parse(db.prepare("SELECT raw FROM quote_origins WHERE quote_id = ?").pluck().get(id) as string).anchor;

  it("moves a quote to the printed page when corpus-mcp relabels its anchor, unless a person set another page", async () => {
    atFilePage("17");
    const id = saved(await addQuote(db, { work: "main:7", text: "Work is a story" }, options())).id;
    const other = saved(await addQuote(db, { work: "main:7", text: "we tell ourselves" }, options())).id;
    db.prepare("UPDATE quotes SET locator = '99', edited = 1 WHERE id = ?").run(other);
    corpus.changes = [anchorChange(1, id, { ...anchorOf(id), page_label: "16", end_page_label: "16" }), anchorChange(2, other, { ...anchorOf(other), page_label: "16", end_page_label: "16" })];
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 2, updated: 2, relabelled: 1 });
    expect(citeQuote(db, id)).toMatchObject({ locator_text: "p. 16" });
    expect(db.prepare("SELECT kind, before, after, actor FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").get(id))
      .toEqual({ kind: "locator", before: '{"locator":"p. 17"}', after: '{"locator":"p. 16"}', actor: "corpus-mcp" });
    expect(citeQuote(db, other).locator_text).toBe("p. 99");
    // A change that keeps the label moves nothing.
    corpus.changes.push(anchorChange(3, id, { ...anchorOf(id), sha256: "def" }));
    expect(await followAnchors(db, corpus)).toMatchObject({ read: 1, updated: 1, relabelled: 0 });
  });

  it("lets a person edit a quote whose dropped ligatures corpus-mcp restored, against either reading", async () => {
    const stored = "Tis non-tangible thing is the subject.";
    const printed = "This non-tangible thing is the subject.";
    corpus.verify = async () => ({ match: true, exact: false, text: printed, locator: "p. 16", page_label: "16", section: null,
      anchor: { calibre_uuid: unfiledBook.calibre_uuid, sha256: "abc", start_page: 16, start_offset: 0, text: stored }, book: unfiledBook,
      restored: { kind: "dropped-ligatures", letters: ["h"], stored_text: stored } });
    const id = saved(await addQuote(db, { work: "main:7", text: printed }, options())).id;
    expect(getQuote(db, id).text).toBe(printed);
    expect(editQuote(db, { id, text: "This non-tangible thing [the work] is the subject." }, "jo@example.org").changed).toEqual(["text"]);
    expect(() => editQuote(db, { id, text: "This tangible thing is the subject." }, "jo@example.org")).toThrow();
  });
});

describe("the sentences around a quote an agent saves", () => {
  const TEXT = "It begins when an individual becomes the target of disrespectful behavior.";
  let asked: [string, number, number][];
  beforeEach(() => {
    asked = [];
    corpus.pages = async (book, start, count) => {
      asked.push([book, start, count]);
      return [{ page: 39, text: "Something else. The last page ended here." }, { page: 40, text: PAGE }, { page: 41, text: "But it can be stopped. Often it isn't. A third sentence." }];
    };
  });

  it("come with every verified save, for the agent to judge whether it reads alone", async () => {
    const r = await addQuote(db, { work: "main:42", text: TEXT }, options());
    expect(asked).toEqual([["main:42", 39, 3]]);
    expect(r.context).toEqual({
      before: "The last page ended here. Mobbing is an emotional assault.", after: "But it can be stopped. Often it isn't.", ask: expect.stringMatching(/without these sentences.*author's own view.*extends/),
    });
    // Whatever its first word: nothing guesses whether the quote needs them.
    corpus.pages = async () => [{ page: 40, text: "Work is a story we tell ourselves. Or so they say." }];
    expect((await addQuote(db, { work: "main:7", text: "Work is a story we tell ourselves." }, options())).context).toMatchObject({ before: null, after: "Or so they say." });
  });

  it("come again when it's lengthened", async () => {
    const { id } = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options()));
    const r = await addQuote(db, { work: "main:42", text: PAGE, extends: id }, options());
    expect(r).toMatchObject({ extended: id, context: { before: "Something else. The last page ended here." } });
  });

  it("come with a quote already saved, whose first answer the agent may not have seen", async () => {
    const context = { before: "The last page ended here. Mobbing is an emotional assault.", after: "But it can be stopped. Often it isn't." };
    const { id } = saved(await addQuote(db, { work: "main:42", text: TEXT, request_id: "once" }, options()));
    expect(await addQuote(db, { work: "main:42", text: TEXT, request_id: "once" }, options())).toMatchObject({ saved: false, quote: { id }, context });
    expect(await addQuote(db, { work: "main:42", text: TEXT }, options())).toMatchObject({ saved: false, quote: { id }, context });
    expect(await addQuote(db, { work: "main:42", text: TEXT, extends: id }, options())).toMatchObject({ saved: false, quote: { id }, context });
    // Not once a person has approved it: it's been judged, and an agent can't lengthen it.
    promote(db, id, "owner@example.com");
    expect(await addQuote(db, { work: "main:42", text: TEXT }, options())).not.toHaveProperty("context");
  });

  it("aren't given when the quote's words aren't where its anchor says", async () => {
    const { id } = saved(await addQuote(db, { work: "main:42", text: TEXT }, options()));
    corpus.pages = async () => [{ page: 40, text: `A new preface. ${PAGE}` }];
    const r = await addQuote(db, { work: "main:42", text: TEXT }, options());
    expect(r).toMatchObject({ saved: false, quote: { id } });
    expect(r).not.toHaveProperty("context");
  });

  it("are left out, with the quote saved all the same, when the pages can't be read", async () => {
    corpus.pages = async () => {
      throw new CorpusError(0, "unreachable");
    };
    const r = await addQuote(db, { work: "main:42", text: TEXT }, options());
    expect(r.saved).toBe(true);
    expect(r).not.toHaveProperty("context");
  });

  it("aren't read for a person saving from a reader, or a quote with no text to check", async () => {
    expect(await addQuote(db, { work: "main:42", text: TEXT }, { ...options(), reader: true })).not.toHaveProperty("context");
    expect(await addQuote(db, { work: "davenport1999mobbing", text: "Spoken from the book." }, { ...options(), origin: "capture" })).not.toHaveProperty("context");
    expect(asked).toEqual([]);
  });

  it("run across the pages, two on each side, cut short when long", () => {
    const pages = [{ page: 1, text: "First. Second sentence" }, { page: 2, text: "goes on here. Third one. It starts. Then." }, { page: 3, text: "Another one. Too far." }];
    const at = (start: number, end: number) => ({ start_page: 1, start_offset: start, end_page: 1, end_offset: end });
    expect(surroundings(pages, at(25, 35))).toEqual({ before: "Second sentence goes on here. Third one.", after: "Then. Another one." });
    // The quote left off its own stop.
    expect(surroundings(pages, at(25, 34))?.after).toBe("Then. Another one.");
    expect(surroundings([{ page: 1, text: "All of it." }], { start_page: 0, start_offset: 0, end_page: 0, end_offset: 10 })).toEqual({ before: null, after: null });
    expect(surroundings(pages.slice(0, 1), at(25, 35))).toBeNull();
    const long = surroundings([{ page: 1, text: `${"word ".repeat(300)}QUOTE ${"word ".repeat(300)}` }], { start_page: 0, start_offset: 1500, end_page: 0, end_offset: 1505 })!;
    expect(long.before).toMatch(/^…word .*word$/);
    expect(long.after).toMatch(/^word .*word…$/);
    expect(Math.max(long.before!.length, long.after!.length)).toBeLessThanOrEqual(601);
  });
});

describe("the refers_back worklist", () => {
  it("lists a quote until a person reads it as standing alone, or its opening no longer points back", async () => {
    const { id } = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options()));
    const listed = () => (worklist(db, "refers_back") as { quotes: { id: number }[] }).quotes.map((q) => q.id);
    const counted = () => overview(db).queues.refers_back;
    expect(listed()).toContain(id);
    expect(counted()).toBe(listed().length);

    const before = counted();
    readsAlone(db, id, "owner@example.com");
    readsAlone(db, id, "owner@example.com");
    expect(listed()).not.toContain(id);
    expect(counted()).toBe(before - 1);
    expect(db.prepare("SELECT COUNT(*) FROM history WHERE quote_id = ? AND kind = 'reads_alone'").pluck().get(id)).toBe(1);

    // Lengthened to take in what "It" is, another leaves the list by itself; an unparsed record never joins it.
    const other = saved(await addQuote(db, { work: "main:7", text: "Work is a story we tell ourselves." }, options())).id;
    const set = db.prepare("UPDATE quotes SET text = ?, status = ? WHERE id = ?");
    const was = listed().length;
    set.run("This is a story we tell ourselves.", "unparsed", other);
    refreshSentences(db);
    expect([listed().length, counted()]).toEqual([was, was]);
    set.run("This is a story we tell ourselves.", "verified", other);
    expect(listed()).toContain(other);
    set.run("Work is hard. This is a story we tell ourselves.", "verified", other);
    refreshSentences(db);
    expect(listed()).not.toContain(other);
    expect(() => readsAlone(db, other, "owner@example.com")).toThrow(/doesn't open with a word that refers back/);
  });

  it("is left by a bracketed clarification an agent proposes and a person accepts", async () => {
    const { id } = saved(await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options()));
    const propose = (text: string) => proposeFix(db, { id, text, rationale: "Say what It is." }, "agent");
    // Brackets only: other words, and words left out, which would shorten the quote, are refused.
    for (const text of ["Mobbing begins when an individual becomes the target", "It begins when … becomes the target", "It begins when […] becomes the target", "It […] begins when an individual becomes the target", "It begins"]) {
      expect(() => propose(text)).toThrow(/only \[a bracketed clarification\]/);
    }
    const { proposal } = propose("It [mobbing] begins when an individual becomes the target");
    expect(getQuote(db, id).text).toBe("It begins when an individual becomes the target");
    reviewProposal(db, proposal.id, "accept", "owner@example.com");
    expect(getQuote(db, id)).toMatchObject({ text: "It [mobbing] begins when an individual becomes the target", status: "verified" });
    expect(openingWord(db, id)).toBeNull();
  });

  it("isn't offered to agents, who judge what they save as they save it", async () => {
    await addQuote(db, { work: "main:42", text: "It begins when an individual becomes the target" }, options());
    const server = createServer(db, [], { writer: () => db, corpus, primary: PRIMARY });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: "some-agent", version: "0.9" });
    await client.connect(a);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await client.callTool({ name, arguments: args });
        return { error: Boolean(r.isError), text: (r.content as { text: string }[])[0].text };
      };
      const counts = await call("worklist", {});
      expect(JSON.parse(counts.text)).toMatchObject({ queues: { anchor_missing: expect.any(Number) } });
      expect(counts.text).not.toContain("refers_back");
      expect((await call("worklist", { queue: "refers_back" })).error).toBe(true);
      expect((await call("worklist", { queue: "anchor_missing" })).error).toBe(false);
      const { tools } = await client.listTools();
      expect(JSON.stringify(tools)).not.toContain("refers_back");
      expect(tools.find((t) => t.name === "add_quote")!.description).toMatch(/recognize as their own view if it were read alone/);
    } finally {
      await client.close();
    }
  });
});

describe("unpaginated sources and non-blocking locators (docs/dev-briefs/unpaginated-locators.md)", () => {
  const TEXT = "Work is a story";
  const change = (seq: number, quote_id: number, anchor: Record<string, unknown>): AnchorChange => ({ seq, quote_id, kind: "reanchored", status: "verified", anchor, at: "2026-12-16T00:00:00Z" });
  const anchorOf = (id: number) => JSON.parse(db.prepare("SELECT raw FROM quote_origins WHERE quote_id = ?").pluck().get(id) as string).anchor;
  const row = (id: number) => db.prepare("SELECT locator_kind, locator, flags, grade FROM quotes WHERE id = ?").get(id) as { locator_kind: string; locator: string | null; flags: string; grade: string };
  const flagsOf = (id: number) => JSON.parse(row(id).flags) as string[];
  /** corpus-mcp after Phase 0: a source with this label_source, the passage on file page 81 with this printed label. */
  const source = (label_source: string, page_label: string | null, section: string | null = "Chapter 3: Watching") => {
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: page_label ? `p. ${page_label}` : null, page_label, section, label_source,
      anchor: { calibre_uuid: unfiledBook.calibre_uuid, sha256: "abc", start_page: 80, start_offset: 0, end_page: 80, end_offset: 15, page_label, end_page_label: page_label,
        label_source, section, text: r.text, prefix: "", suffix: "" }, book: unfiledBook });
  };
  const warned = (r: Record<string, unknown>) => (r.warnings as string[]).join(" ");

  it("never refuses a verified passage over pagination", async () => {
    source("unpaginated", null);
    const r = await addQuote(db, { work: "main:7", text: TEXT, page_label: "81" }, options());
    expect(r).toMatchObject({ saved: true, quote: { locator: "chap. 3" }, position: { label_source: "unpaginated" } });
    expect(warned(r)).toMatch(/no printed page numbers, so page_label "81" was not used; located as chap\. 3/);
  });

  it("keeps a page given for a PDF whose numbering is file positions, flagged, and never cites a file position", async () => {
    source("file", null);
    const given = await addQuote(db, { work: "main:7", text: TEXT, page_label: "27" }, options());
    expect(given).toMatchObject({ saved: true, quote: { locator: "p. 27", flags: ["unverified_page"], grade: "B" } });
    expect(warned(given)).toMatch(/Kept your page_label "27" because this PDF's page numbering isn't pinned yet/);
    expect(citeQuote(db, saved(given).id).warnings.join(" ")).toMatch(/cited using the page that was supplied/);
    const bare = await addQuote(db, { work: "main:7", text: "a story we tell" }, options());
    expect(bare).toMatchObject({ saved: true, quote: { locator: "chap. 3", flags: ["unverified_page"] } });
    expect(citeQuote(db, saved(bare).id).warnings.join(" ")).toMatch(/cited by chapter\/section/);
  });

  it("lets pinned or PDF numbering override a page given, and keeps a page given over inferred numbering", async () => {
    source("pinned", "40");
    const pinned = await addQuote(db, { work: "main:7", text: TEXT, page_label: "99" }, options());
    expect(pinned).toMatchObject({ saved: true, quote: { locator: "p. 40", flags: [] } });
    expect(warned(pinned)).toMatch(/Source prints p\. 40, not p\. 99; saved as p\. 40/);
    source("inferred", "28");
    const inferred = await addQuote(db, { work: "main:7", text: "a story we tell", page_label: "27" }, options());
    expect(inferred).toMatchObject({ saved: true, quote: { locator: "p. 27", flags: ["page_disagrees"], grade: "B" } });
    expect(warned(inferred)).toMatch(/\(inferred\) puts this on p\. 28; kept your p\. 27/);
  });

  it("flags a source with no printed pages and no outline unpaginated, not no_locator, and keeps it grade A", async () => {
    source("unpaginated", null, null);
    const r = await addQuote(db, { work: "main:7", text: TEXT }, options());
    expect(r).toMatchObject({ saved: true, quote: { locator: null, flags: ["unpaginated"], grade: "A" } });
    expect(citeQuote(db, saved(r).id).warnings.join(" ")).toMatch(/no printed page numbers or chapter outline/);
  });

  it("uses the source's place over a locator given for a verified passage, and says so", async () => {
    source("unpaginated", null, "7 Watching › 7.2 The Glass Office");
    const r = await addQuote(db, { work: "main:7", text: TEXT, locator: "sec. 2" }, options());
    expect(r).toMatchObject({ saved: true, quote: { locator: "sec. 7.2" } });
    expect(warned(r)).toMatch(/The source places this passage at sec\. 7\.2, not sec\. 2; saved as sec\. 7\.2/);
    const same = await addQuote(db, { work: "main:7", text: "a story we tell", locator: "sec. 7.2" }, options());
    expect(warned(same)).not.toMatch(/places this passage/);
  });

  it("brings the grade back to A when a person settles a page warning", async () => {
    source("file", null);
    const id = saved(await addQuote(db, { work: "main:7", text: TEXT, page_label: "27" }, options())).id;
    expect(row(id).grade).toBe("B");
    editQuote(db, { id, locator: "p. 28" }, "jo@example.org");
    expect(row(id)).toMatchObject({ grade: "A", flags: "[]" });
  });

  it("saves a transcribed quote's chapter, section, or paragraph as given", async () => {
    const work = (db.prepare("SELECT id FROM works LIMIT 1").pluck().get() as number);
    const key = `quote:${work}`;
    for (const [locator, shown] of [["chap. 3", "chap. 3"], ["sec. Introduction", "sec. Introduction"], ["para. 4", "para. 4"], ["Kindle loc. 208", "Kindle loc. 208"], ["p. 44", "p. 44"]]) {
      const r = await addQuote(db, { work: key, text: `A transcribed passage at ${locator}`, locator }, options());
      expect(saved(r).locator).toBe(shown);
    }
  });

  it("follows a page to a section when the PDF is marked unpaginated, and back when printed pages are pinned", async () => {
    source("file", null, "7 Watching › The Glass Office");
    const id = saved(await addQuote(db, { work: "main:7", text: TEXT }, options())).id;
    expect(row(id)).toMatchObject({ locator_kind: "chapter", locator: "7" });
    expect(flagsOf(id)).toContain("unverified_page");
    // Pinned: the page it prints.
    corpus.changes = [change(1, id, { ...anchorOf(id), page_label: "64", end_page_label: "64", label_source: "pinned" })];
    expect(await followAnchors(db, corpus)).toMatchObject({ relabelled: 1 });
    expect(row(id)).toMatchObject({ locator_kind: "page", locator: "64", grade: "A" });
    expect(flagsOf(id)).not.toContain("unverified_page");
    // Marked unpaginated: back to its chapter.
    corpus.changes.push(change(2, id, { ...anchorOf(id), page_label: null, end_page_label: null, label_source: "unpaginated" }));
    expect(await followAnchors(db, corpus)).toMatchObject({ relabelled: 1 });
    expect(row(id)).toMatchObject({ locator_kind: "chapter", locator: "7" });
    expect(db.prepare("SELECT after FROM history WHERE quote_id = ? AND kind = 'locator' ORDER BY id DESC LIMIT 1").pluck().get(id)).toBe('{"locator":"chap. 7"}');
  });

  it("reconciles a page given when the PDF is pinned: agreeing clears the flag, disagreeing leaves it for a person", async () => {
    source("file", null);
    const agrees = saved(await addQuote(db, { work: "main:7", text: TEXT, page_label: "27" }, options())).id;
    const differs = saved(await addQuote(db, { work: "main:7", text: "a story we tell", page_label: "27" }, options())).id;
    const marked = saved(await addQuote(db, { work: "main:7", text: "we tell ourselves", page_label: "27" }, options())).id;
    corpus.changes = [
      change(1, agrees, { ...anchorOf(agrees), page_label: "27", end_page_label: "27", label_source: "pinned" }),
      change(2, differs, { ...anchorOf(differs), page_label: "28", end_page_label: "28", label_source: "pinned" }),
      change(3, marked, { ...anchorOf(marked), label_source: "unpaginated" }),
    ];
    await followAnchors(db, corpus);
    expect(row(agrees)).toMatchObject({ locator: "27" });
    expect(flagsOf(agrees)).toEqual([]);
    expect(row(differs)).toMatchObject({ locator: "27" });
    expect(flagsOf(differs)).toContain("unverified_page");
    expect(row(marked)).toMatchObject({ locator: "27" });
    expect(flagsOf(marked)).toEqual(["page_disagrees"]);
    expect(searchQuotes(db, { flag: "page_disagrees", status: "any" }).quotes.map((q) => q.id)).toEqual([marked]);
  });

  it("never moves a place a person set, even one that matches the old anchor, but follows after other edits", async () => {
    source("file", null, "7 Watching › The Glass Office");
    const chosen = saved(await addQuote(db, { work: "main:7", text: TEXT }, options())).id;
    const commented = saved(await addQuote(db, { work: "main:7", text: "a story we tell" }, options())).id;
    // A person sets the place the anchor already gives; another fixes only the comment.
    editQuote(db, { id: chosen, locator: "chap. 8" }, "jo@example.org");
    editQuote(db, { id: chosen, locator: "chap. 7" }, "jo@example.org");
    editQuote(db, { id: commented, comment: "Better words." }, "jo@example.org");
    corpus.changes = [chosen, commented].map((id, i) => change(i + 1, id, { ...anchorOf(id), page_label: "64", end_page_label: "64", label_source: "pinned" }));
    expect(await followAnchors(db, corpus)).toMatchObject({ relabelled: 1 });
    expect(row(chosen)).toMatchObject({ locator_kind: "chapter", locator: "7" });
    expect(row(commented)).toMatchObject({ locator_kind: "page", locator: "64" });
  });

  it("clears unverified_page when a file-position PDF is found to have no printed pages, keeping its chapter", async () => {
    source("file", null);
    const id = saved(await addQuote(db, { work: "main:7", text: TEXT }, options())).id;
    expect(row(id)).toMatchObject({ locator_kind: "chapter", locator: "3", grade: "B" });
    corpus.changes = [change(1, id, { ...anchorOf(id), label_source: "unpaginated" })];
    expect(await followAnchors(db, corpus)).toMatchObject({ relabelled: 1 });
    expect(row(id)).toMatchObject({ locator_kind: "chapter", locator: "3", grade: "A" });
    expect(flagsOf(id)).toEqual([]);
    expect(db.prepare("SELECT kind FROM history WHERE quote_id = ? ORDER BY id DESC LIMIT 1").pluck().get(id)).toBe("flags");
  });

  it("leaves a chapter saved before section locators alone when the anchor only gains label_source", async () => {
    source("unpaginated", null, "Part One › Introduction");
    const id = saved(await addQuote(db, { work: "main:7", text: TEXT }, options())).id;
    db.prepare("UPDATE quotes SET locator_kind = 'chapter', locator = 'Introduction' WHERE id = ?").run(id);
    corpus.changes = [change(1, id, { ...anchorOf(id), sha256: "def" })];
    expect(await followAnchors(db, corpus)).toMatchObject({ relabelled: 0 });
    expect(row(id)).toMatchObject({ locator_kind: "chapter", locator: "Introduction" });
    expect(fillChapterLocators(db)).toEqual([]);
  });

  it("backfills quotes saved before label_source: a file position becomes its chapter, a page given is flagged, a pending proposal is left", async () => {
    // As add_quote saved them before Phase 0, from a server that sent file positions as page_label.
    corpus.verify = async (r) => ({ match: true, exact: true, text: r.text, locator: "p. 81", page_label: "81", section: "Chapter 3: Watching",
      anchor: { calibre_uuid: unfiledBook.calibre_uuid, sha256: "abc", start_page: 80, start_offset: 0, end_page: 80, end_offset: 15, page_label: "81", end_page_label: "81",
        section: "Chapter 3: Watching", text: r.text, prefix: "", suffix: "" }, book: unfiledBook });
    const position = saved(await addQuote(db, { work: "main:7", text: TEXT }, options())).id;
    const supplied = saved(await addQuote(db, { work: "main:7", text: "a story we tell" }, options())).id;
    const proposed = saved(await addQuote(db, { work: "main:7", text: "we tell ourselves" }, options())).id;
    db.prepare("UPDATE quotes SET locator = '12' WHERE id = ?").run(supplied);
    db.prepare(`INSERT INTO proposals (quote_id, change, before, rationale, proposer, created_at) VALUES (?, '{"locator":"p. 10"}', '{"locator":"p. 81"}', 'two-up', 'agent', 'now')`).run(proposed);
    // Phase 0's first refresh: the same anchors, now saying their labels are file positions.
    corpus.changes = [position, supplied, proposed].map((id, i) => change(i + 1, id, { ...anchorOf(id), page_label: null, end_page_label: null, label_source: "file" }));
    // followAnchors moves the one still at its file position, and leaves the one with a pending proposal.
    expect(await followAnchors(db, corpus)).toMatchObject({ relabelled: 1 });
    expect(row(position)).toMatchObject({ locator_kind: "chapter", locator: "3" });
    db.prepare("UPDATE quotes SET locator_kind = 'page', locator = '81', flags = '[]' WHERE id = ?").run(position);
    const dry = fillPlaceLocators(db);
    expect(dry.map((f) => [f.id, f.from, f.to, f.left ?? null])).toEqual([
      [position, "p. 81", "chap. 3", null], [supplied, "p. 12", "p. 12", null], [proposed, "p. 81", "chap. 3", "proposal"]]);
    fillPlaceLocators(db, { apply: true, actor: "authoring" });
    expect(row(position)).toMatchObject({ locator_kind: "chapter", locator: "3" });
    expect(flagsOf(position)).toEqual(["unverified_page"]);
    expect(row(supplied)).toMatchObject({ locator: "12" });
    expect(flagsOf(supplied)).toEqual(["unverified_page"]);
    expect(row(proposed)).toMatchObject({ locator: "81" });
    expect(fillPlaceLocators(db).filter((f) => !f.left)).toEqual([]);
  });
});
