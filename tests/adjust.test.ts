import http from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import { type AdjustArgs, adjustQuote, whyFixed, withReading } from "../src/adjust.js";
import { type Book, type CorpusClient, CorpusError, addQuote } from "../src/capture.js";
import { ADJUST_PATH, bookQuotes, handleAdjust } from "../src/corpus-api.js";
import type { DB } from "../src/db.js";
import { editQuote } from "../src/edits.js";
import { currentAnchor, getQuote, searchQuotes } from "../src/queries.js";
import { promote, publicChoice } from "../src/selection.js";
import { makeStore } from "./fixture.js";

const JO = "corpus-mcp:jo@example.org";
const book: Book = { calibre_uuid: "99999999-8888-7777-6666-555555555555", book_id: "main:7", title: "An Ebook", authors: ["Roe, Richard"], year: 2020, citekey: null, zotero: null };
/** Two pages of a book; "Work is play." is on the first one twice. */
const PAGES = ["Work is play. The lure of overcoming alienation defines the threat. It involves recognizing how we are free. Work is play.", "Nothing else is so. The end."];
const QUOTE = "It involves recognizing how we are free.";

let db: DB;
let corpus: CorpusClient & { anchors: Map<number, Record<string, unknown>>; fail?: CorpusError; before?: () => void };
let id: number;

/** Where words are, as corpus-mcp answers: the first place on the hinted page, then on any. */
function verify({ text: sent, file_page }: { text: string; file_page?: number }) {
  const wanted = sent.toLowerCase().replace(/\s+/g, " ");
  for (const p of [...(file_page ? [file_page - 1] : []), ...PAGES.keys()]) {
    const at = PAGES[p]?.toLowerCase().indexOf(wanted) ?? -1;
    if (at < 0) continue;
    const text = PAGES[p].slice(at, at + wanted.length);
    const label = String(79 + p);
    return { match: true as const, exact: text === sent, text, locator: `p. ${label}`, page_label: label, section: null, book,
      anchor: { calibre_uuid: book.calibre_uuid, sha256: "abc", start_page: p, start_offset: at, end_page: p, end_offset: at + text.length, page_label: label, end_page_label: label, text } };
  }
  return { match: false as const, closest: [], book };
}

beforeEach(async () => {
  db = makeStore();
  const anchors = new Map<number, Record<string, unknown>>();
  corpus = {
    baseUrl: "http://corpus.test", anchors,
    verify: async (r) => {
      if (corpus.fail) throw corpus.fail;
      corpus.before?.();
      return verify(r);
    },
    anchor: async (quoteId, anchor) => void anchors.set(quoteId, anchor),
    dropAnchor: async () => {}, anchorChanges: async () => ({ log: "l", changes: [], last: 0 }), quotes: async () => [],
  };
  id = await save(QUOTE, { tags: ["alienation"], comment: "The turn." });
});

const save = async (text: string, o: { tags?: string[]; comment?: string; reader?: boolean; file_page?: number } = {}) => {
  const { reader, ...args } = o;
  return ((await addQuote(db, { work: "main:7", text, ...args }, { corpus, reader })).quote as { id: number }).id;
};
const move = (text: string, o: Partial<AdjustArgs> = {}) => adjustQuote(db, { id, text, was: QUOTE, ...o }, { corpus, actor: JO });
const ends = (page: number, start: number, length: number) => ({ start_page: page, start_offset: start, end_page: page, end_offset: start + length });

describe("moving a quote's ends", () => {
  it("lengthens it at either end, keeping its number, tags, comment, and old words in its history", async () => {
    const text = `The lure of overcoming alienation defines the threat. ${QUOTE}`;
    expect(await move(text, { at: ends(1, 14, text.length) })).toMatchObject({ saved: true, adjusted: id, anchored: true, warnings: [], book: { book_id: "main:7" } });
    expect(getQuote(db, id)).toMatchObject({ id, text, status: "verified", comment: "The turn.", locator: "p. 79", edited: true, flags: [], tags: [expect.objectContaining({ tag: "alienation" })] });
    expect(corpus.anchors.get(id)).toMatchObject({ start_offset: 14 });
    expect(currentAnchor(db, id)).toMatchObject({ start_offset: 14 });
    expect(db.prepare("SELECT before, after, actor FROM history WHERE quote_id = ? AND kind = 'adjusted'").all(id)).toEqual([{ before: QUOTE, after: text, actor: JO }]);
    expect(searchQuotes(db, { query: "lure alienation" }).quotes.map((q) => q.id)).toEqual([id]);
  });

  it("trims it, and lengthens it again by its new words", async () => {
    const short = "recognizing how we are free.";
    await move(short);
    expect(getQuote(db, id).text).toBe(short);
    expect(publicChoice(db, id).sentence).toMatchObject({ starts: false });
    await move(QUOTE, { was: short });
    expect(getQuote(db, id).text).toBe(QUOTE);
  });

  it("works on a quote a person saved, or promoted, which stays promoted; an agent can't lengthen it after", async () => {
    const mine = await save("Nothing else is so.", { reader: true });
    await adjustQuote(db, { id: mine, text: "Nothing else is so. The end.", was: "Nothing else is so." }, { corpus, actor: JO });
    expect(getQuote(db, mine)).toMatchObject({ text: "Nothing else is so. The end.", generative: false });

    promote(db, id, "owner@example.com");
    await move("recognizing how we are free.");
    expect(publicChoice(db, id)).toMatchObject({ shown: true, promoted: { by: "owner@example.com" } });
    await expect(addQuote(db, { work: "main:7", text: QUOTE, extends: id }, { corpus })).rejects.toThrow(/edited by a person/);
  });

  it("moves the page with the passage, but not a page a person set", async () => {
    const end = await save("The end.");
    const other = await save("Nothing else is so.");
    const to = (n: number, was: string, text: string) => adjustQuote(db, { id: n, text, was }, { corpus, actor: JO });
    // As if each had been quoted from page 79 before.
    for (const n of [end, other]) {
      db.prepare("UPDATE quote_origins SET raw = json_set(raw, '$.anchor.page_label', '79', '$.anchor.end_page_label', '79') WHERE quote_id = ?").run(n);
    }
    db.prepare("UPDATE quotes SET locator = '79' WHERE id = ?").run(end);
    db.prepare("UPDATE quotes SET locator = '12' WHERE id = ?").run(other);
    await to(end, "The end.", "so. The end.");
    await to(other, "Nothing else is so.", "Nothing else");
    expect([getQuote(db, end).locator, getQuote(db, other).locator]).toEqual(["p. 80", "p. 12"]);
    expect(db.prepare("SELECT reason FROM history WHERE quote_id = ? AND kind = 'adjusted'").pluck().get(end)).toMatch(/p\. 79 is now p\. 80/);
  });

  it("refuses, changing nothing, when the words aren't found, are another quote's, or the page shown is out of date", async () => {
    await expect(move("Words the book hasn't.")).rejects.toThrow(/Not found/);
    const other = await save("Nothing else is so.");
    await expect(move("Nothing else is so.")).rejects.toThrow(new RegExp(`Quote ${other} already has these words`));
    await expect(move("recognizing how", { was: "Some other words" })).rejects.toThrow(/changed after this page was loaded/);
    await expect(move(" ")).rejects.toThrow(/no words/);
    await expect(move("x".repeat(2001))).rejects.toThrow(/the limit is 2000/);
    await expect(adjustQuote(db, { id: 99999, text: "x", was: "x" }, { corpus, actor: JO })).rejects.toThrow(/no quote 99999/);
    corpus.fail = new CorpusError(404, "no-text", { error: "no-text", book });
    await expect(move("recognizing how")).rejects.toThrow(/couldn't be checked/);
    expect(getQuote(db, id)).toMatchObject({ text: QUOTE, edited: false, flags: [] });
    expect(db.prepare("SELECT COUNT(*) FROM quote_origins WHERE quote_id = ?").pluck().get(id)).toBe(1);
  });

  it("refuses another quote's words whatever their case or punctuation, but takes in or leaves out its own last stop", async () => {
    const other = await save("Nothing else is so.");
    await expect(move("nothing else is so")).rejects.toThrow(new RegExp(`Quote ${other} already has these words`));
    expect(await move(QUOTE.slice(0, -1))).toMatchObject({ saved: true });
    expect(await move(QUOTE, { was: QUOTE.slice(0, -1) })).toMatchObject({ saved: true, quote: { text: QUOTE } });
  });

  it("refuses when the quote changes while its words are being checked", async () => {
    corpus.before = () => db.prepare("UPDATE quotes SET text = 'Edited meanwhile.' WHERE id = ?").run(id);
    await expect(move("recognizing how we are free.")).rejects.toThrow(/changed after this page was loaded/);
    expect(getQuote(db, id).text).toBe("Edited meanwhile.");
  });

  it("refuses words found somewhere other than where the ends are", async () => {
    const last = PAGES[0].lastIndexOf("Work is play.");
    await expect(move("Work is play.", { at: ends(1, last, 13) })).rejects.toThrow(/somewhere else nearby/);
    expect(getQuote(db, id).text).toBe(QUOTE);
    expect(await move("Work is play.", { at: ends(1, 0, 13) })).toMatchObject({ saved: true });
  });

  it("refuses a quote with marks added by hand, a transcribed one, and one its source has lost, and says so in the reader's list", async () => {
    const listed = () => bookQuotes(db, "main:7").quotes.find((q) => q.id === id)!.not_adjustable;
    expect(listed()).toBeNull();
    for (const text of ["It [the threat] involves recognizing how we are free.", "*It* involves recognizing how we are free.", "It involves … how we are free."]) {
      editQuote(db, { id, text }, "jo@example.org");
      expect(listed()).toMatch(/marks added by hand/);
      await expect(move("recognizing how")).rejects.toThrow(/can't be moved, because its words differ/);
    }
    editQuote(db, { id, text: QUOTE }, "jo@example.org");
    expect(listed()).toBeNull();
    db.prepare("UPDATE quotes SET flags = '[\"anchor_lost\"]' WHERE id = ?").run(id);
    expect(listed()).toMatch(/weren't found/);
    expect(whyFixed({ kind: "quote", status: "transcribed", text: "x", flags: [] }, null)).toMatch(/wasn't checked/);
    expect(whyFixed({ kind: "note", status: "transcribed", text: "", flags: [] }, null)).toMatch(/note/);
  });

  it("answers a retry, or no change, with the quote as it is", async () => {
    expect(await move(QUOTE)).toMatchObject({ saved: false, reason: expect.stringMatching(/already has these words/) });
    const args = { text: "recognizing how we are free.", request_id: "once" };
    expect(await move(args.text, args)).toMatchObject({ saved: true });
    expect(await move(args.text, args)).toMatchObject({ saved: false, quote: { id, text: args.text } });
    expect(db.prepare("SELECT COUNT(*) FROM history WHERE quote_id = ? AND kind = 'adjusted'").pluck().get(id)).toBe(1);
  });

  it("keeps the new words and flags the anchor when it can't be stored", async () => {
    corpus.anchor = async () => {
      throw new CorpusError(400, "no");
    };
    expect(await move("recognizing how we are free.")).toMatchObject({ saved: true, anchored: false, warnings: [expect.stringMatching(/didn't store/)] });
    expect(getQuote(db, id).flags).toContain("anchor_missing");
  });

  it("keeps the letters a PDF's text lost to ligatures as the quote has them", () => {
    expect(withReading("so Te efect was afer all", "Te efect was", "The effect was")).toBe("so The effect was afer all");
    expect(withReading("Te efect", "Te efect was", "The effect")).toBe("Te efect");
  });
});

describe("POST /api/corpus/quotes/<id>/adjust", () => {
  it("moves the ends as the person the reader names, and says why when it doesn't", async () => {
    const server = http.createServer((req, res) => {
      const m = ADJUST_PATH.exec(new URL(req.url ?? "/", "http://x").pathname)!;
      void handleAdjust({ writer: () => db, corpus, primary: "users/1" }, req, res, m[1] as "corpus", Number(m[2]));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/corpus/quotes/${id}/adjust`;
    const post = (body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const text = "recognizing how we are free.";
      const ok = await post({ text, was: QUOTE, at: ends(1, PAGES[0].indexOf(text), text.length), by: "jo@example.org" });
      expect([ok.status, await ok.json()]).toEqual([200, expect.objectContaining({ saved: true, adjusted: id })]);
      expect(db.prepare("SELECT actor FROM history WHERE quote_id = ? AND kind = 'adjusted'").pluck().get(id)).toBe(JO);
      const stale = await post({ text: "recognizing", was: QUOTE });
      expect([stale.status, await stale.json()]).toEqual([422, expect.objectContaining({ error: "changed", message: expect.stringMatching(/Reload/) })]);
      for (const body of [{}, { text: "x" }, { text: "x", was: "x", at: { start_page: 0 } }, []]) expect((await post(body)).status).toBe(400);
      expect((await fetch(url)).status).toBe(405);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("a longer passage that begins as a saved quote does", () => {
  it("is in any script, telling words apart by their combining marks", async () => {
    const greek = "ἀρχή ".repeat(40).trim();
    PAGES.push(`${greek} καὶ τέλος. ${greek} ADHD. की. कि.`);
    try {
      const at = { file_page: 3 };
      const first = await save(greek, at);
      for (const text of [`${greek} καὶ τέλος.`, `${greek} ADHD.`]) {
        expect(await addQuote(db, { work: "main:7", text, ...at }, { corpus })).toMatchObject({ saved: true, warnings: [expect.stringMatching(new RegExp(`Quote ${first}\\b.*begins with the same words`))] });
      }
      const [ki, kii] = [await save("कि", at), await addQuote(db, { work: "main:7", text: "की", ...at }, { corpus })];
      expect(kii).toMatchObject({ saved: true, warnings: [] });
      expect((kii.quote as { id: number }).id).not.toBe(ki);
      expect(await addQuote(db, { work: "main:7", text: "कि", ...at }, { corpus })).toMatchObject({ saved: false, quote: { id: ki } });
    } finally {
      PAGES.pop();
    }
  });

  it("is saved, not taken for the saved quote, with a note of the other", async () => {
    const start = "alienation ".repeat(15).trim();
    PAGES.push(`${start} sets us free. ${start} binds us.`);
    try {
      const first = await save(`${start} sets us`, { file_page: 3 });
      const longer = await addQuote(db, { work: "main:7", text: `${start} sets us free.`, file_page: 3 }, { corpus });
      expect(longer).toMatchObject({ saved: true, warnings: [expect.stringMatching(new RegExp(`Quote ${first} of this work begins with the same words.*extends`))] });
      const person = await addQuote(db, { work: "main:7", text: `${start} sets us free. ${start}`, file_page: 3 }, { corpus, reader: true });
      expect((person.warnings as string[])[0]).not.toMatch(/extends/);
      // The same words again, whatever their spacing and case, are still the one quote.
      expect(await addQuote(db, { work: "main:7", text: `${start.toUpperCase()}  sets us`, file_page: 3 }, { corpus })).toMatchObject({ saved: false, quote: { id: first } });
      editQuote(db, { id: first, text: `${start} sets us [all]` }, "jo@example.org");
      expect(await addQuote(db, { work: "main:7", text: `${start} sets us` }, { corpus })).toMatchObject({ saved: false, quote: { id: first } });
    } finally {
      PAGES.pop();
    }
  });
});
