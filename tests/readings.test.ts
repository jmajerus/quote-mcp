import { beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { type AnchorChange, type CorpusClient, addQuote, followAnchors, followReadingAliases, followReadingMatches, retryAnchors } from "../src/capture.js";
import { handleCorpusQuotes, readingQuotes } from "../src/corpus-api.js";
import { deleteQuote } from "../src/edits.js";
import type { DB } from "../src/db.js";
import { getMeta } from "../src/db.js";
import { holdingsCounts } from "../src/holdings.js";
import { anchorService, isPaperAnchor, keepsAnchor } from "../src/papers.js";
import { citeQuote, getQuote } from "../src/queries.js";
import { type ReadingItem, isReadingAnchor, readingRelation, readingsClient, refreshReadingCsl, refreshReadingItems } from "../src/readings.js";
import { makeStore } from "./fixture.js";

const PRIMARY = "users/1";
const ARTICLE = "aaaaaaaa-1111-4111-8111-111111111111"; // unfiled web page, no headings
const FILED = "bbbbbbbb-2222-4222-8222-222222222222"; // filed in Zotero as WEBP0001 ("same")
const EXCERPT = "cccccccc-3333-4333-8333-333333333333"; // a scanned chapter of BOOK0001 ("excerpt_of")
const WEBPAGE = "WEBP0001", BOOK = "BOOK0001";

/** Each reading's text, one paragraph (a "page") per entry. */
const TEXTS: Record<string, string[]> = {
  [ARTICLE]: ["Metrics promise clarity.", "It was a quiet shift in how the work was measured, and nobody noticed.", "Then the numbers became the goal."],
  [FILED]: ["Filed pages read the same.", "Measurement displaces judgment when it is rewarded."],
  [EXCERPT]: ["The guild kept its own counsel.", "Craft knowledge was never written down."],
};

interface Reading { uuid: string; title: string; zotero: ReadingItem["zotero"]; format: string; coverage: string; citekey: string; citekey_source: "pinned" | "zotero" | "proposed" }

/** readings-mcp as its stage-5 API answers (its src/anchors.ts), behind a fake fetch. */
class FakeReadings {
  readings: Reading[] = [
    { uuid: ARTICLE, title: "The Tyranny of Metrics in Everyday Life", zotero: null, format: "html", coverage: "full", citekey: "doe2025tyranny", citekey_source: "proposed" },
    { uuid: FILED, title: "Measured Out", zotero: { library: PRIMARY, key: WEBPAGE, relation: "same" }, format: "html", coverage: "full", citekey: "roe2024measured", citekey_source: "zotero" },
    { uuid: EXCERPT, title: "The New Guilds, chap. 4", zotero: { library: PRIMARY, key: BOOK, relation: "excerpt_of" }, format: "pdf", coverage: "excerpt", citekey: "poe2020guilds", citekey_source: "zotero" },
  ];
  etag = '"r1"';
  /** Whether the items feed lists the readings (the import may not have copied a new one yet); verify knows them either way. */
  listed = true;
  verified: Record<string, unknown>[] = [];
  anchors = new Map<number, Record<string, unknown>>();
  anchorErrors: number[] = [];
  changes: AnchorChange[] = [];
  noText = new Set<string>();
  /** Readings merged into another: the former UUID, and the reading it now is. verify follows them, as readings-mcp does. */
  aliases: Record<string, string> = {};
  /** The readings /api/csl was asked about, and the CSL type it answers with. */
  cslAsked: string[] = [];
  cslType = "article-journal";
  /** A section path for a reading's paragraphs; none by default. */
  sections: Record<string, string> = {};

  ref(r: Reading) {
    return { reading_uuid: r.uuid, key: `reading:${r.uuid}`, zotero: r.zotero, title: r.title, authors: ["Jane Doe"], year: 2025, citekey: r.citekey,
      citekey_source: r.citekey_source, format: r.format, coverage: r.coverage, excerpt_range: r.coverage === "excerpt" ? "chap. 4, pp. 82–115" : null };
  }

  /** The anchor at the passage: a PDF excerpt's pages print 82 on; a reflowable reading's have none, and a paragraph each. */
  anchor(uuid: string, page: number, start: number, end: number, endPage = page) {
    const pdf = uuid === EXCERPT;
    const texts = TEXTS[uuid];
    const text = page === endPage ? texts[page].slice(start, end) : `${texts[page].slice(start)} ${texts[endPage].slice(0, end)}`;
    return { reading_uuid: uuid, sha256: `sha-${uuid.slice(0, 4)}`, start_page: page, start_offset: start, end_page: endPage, end_offset: end,
      page_label: pdf ? String(82 + page) : null, end_page_label: pdf ? String(82 + endPage) : null, label_source: pdf ? "pinned" : "unpaginated",
      section: this.sections[uuid] ?? null, paragraph: pdf ? null : page + 1, end_paragraph: pdf ? null : endPage + 1,
      prefix: texts[page].slice(Math.max(0, start - 40), start), suffix: texts[endPage].slice(end, end + 40), text };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const json = (status: number, b: unknown, headers: Record<string, string> = {}) =>
      new Response(status === 204 || status === 304 ? null : JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });
    if (url.pathname === "/api/verify") {
      this.verified.push(body!);
      const asked = String(body!.reading);
      const former = /^reading:(.+)$/.exec(asked)?.[1];
      const key = former && this.aliases[former] ? `reading:${this.aliases[former]}` : asked;
      const named = this.readings.filter((r) => key === `reading:${r.uuid}` || key === r.uuid || (r.zotero && key === `zotero:${r.zotero.library}/${r.zotero.key}`));
      if (!named.length) return json(404, { error: "no-reading" });
      const withText = named.filter((r) => !this.noText.has(r.uuid));
      if (!withText.length) return json(404, { error: "no-text", reading: this.ref(named[0]) });
      const words = String(body!.text);
      for (const r of withText) {
        const texts = TEXTS[r.uuid];
        for (let p = 0; p < texts.length; p++) {
          const at = texts[p].indexOf(words);
          if (at < 0) {
            // Across two paragraphs: the end of one and the start of the next, joined by a space.
            const joined = `${texts[p]} ${texts[p + 1] ?? ""}`;
            const j = p + 1 < texts.length ? joined.indexOf(words) : -1;
            if (j >= 0 && j < texts[p].length && j + words.length > texts[p].length + 1) {
              const anchor = this.anchor(r.uuid, p, j, j + words.length - texts[p].length - 1, p + 1);
              return json(200, { match: true, exact: true, text: words, locator: null, file_page: p + 1, end_file_page: p + 2, page_label: anchor.page_label,
                end_page_label: anchor.end_page_label, label_source: anchor.label_source, section: anchor.section, paragraph: anchor.paragraph,
                end_paragraph: anchor.paragraph === null ? null : p + 2, anchor, reading: this.ref(r) });
            }
            continue;
          }
          const anchor = this.anchor(r.uuid, p, at, at + words.length);
          return json(200, { match: true, exact: true, text: words, locator: anchor.page_label ? `p. ${anchor.page_label}` : null, file_page: p + 1, end_file_page: p + 1,
            page_label: anchor.page_label, end_page_label: anchor.end_page_label, label_source: anchor.label_source, section: anchor.section,
            paragraph: anchor.paragraph, end_paragraph: anchor.paragraph, anchor, reading: this.ref(r) });
        }
      }
      return json(200, { match: false, closest: [{ reading_uuid: withText[0].uuid, file_page: 1, snippet: TEXTS[withText[0].uuid][0] }], reading: this.ref(withText[0]) });
    }
    if (url.pathname === "/api/anchors" && method === "POST") {
      const status = this.anchorErrors.shift();
      if (status) return json(status, { error: status === 409 ? "stale-anchor" : "unavailable" });
      this.anchors.set(body!.quote_id as number, body!.anchor as Record<string, unknown>);
      return json(201, { quote_id: body!.quote_id, status: "verified", anchor: body!.anchor });
    }
    const drop = /^\/api\/anchors\/(\d+)$/.exec(url.pathname);
    if (drop && method === "DELETE") return this.anchors.delete(Number(drop[1])) ? json(204, null) : json(404, { error: "no-anchor" });
    if (url.pathname === "/api/anchors/changes") {
      const since = Number(url.searchParams.get("since"));
      const after = this.changes.filter((c) => c.seq > since);
      return json(200, { log: "readings-log", changes: after, last: after.at(-1)?.seq ?? since });
    }
    if (url.pathname === "/api/readings/items") {
      if (new Headers(init?.headers).get("if-none-match") === this.etag) return json(304, null);
      return json(200, { version: 1, items: (this.listed ? this.readings : []).map((r) => ({ ...this.ref(r), sha256: "x", indexed_at: "2026-12-17T06:00:00Z" })) }, { etag: this.etag });
    }
    if (url.pathname === "/api/csl") {
      this.cslAsked.push(url.searchParams.get("reading")!);
      const r = this.readings.find((x) => `reading:${x.uuid}` === url.searchParams.get("reading"));
      if (!r) return json(404, { error: "no-reading" });
      return json(200, { key: `reading:${r.uuid}`, citekey: r.citekey, citekey_source: r.citekey_source, csl_source: r.zotero ? "holdings" : "local",
        item: { id: r.citekey, type: this.cslType, title: r.title, author: [{ family: "Doe", given: "Jane" }], issued: { "date-parts": [[2025]] },
          "container-title": "Journal of Measures", page: "67-72", URL: "https://example.org/tyranny", note: `Reading-ID: reading:${r.uuid}` } });
    }
    const pages = /^\/admin\/readings\/([^/]+)\/pages$/.exec(url.pathname);
    if (pages) {
      const texts = TEXTS[decodeURIComponent(pages[1])] ?? [];
      const start = Number(url.searchParams.get("start")), count = Number(url.searchParams.get("count"));
      return json(200, { pages: texts.map((text, i) => ({ page: i + 1, label: null, section: null, text })).filter((p) => p.page >= start && p.page < start + count) });
    }
    return json(404, { error: "not found" });
  };
}

/** A corpus-mcp that records what it was asked, and has no book for anything but BOOK0001, whose text it has. */
function corpus(asked: string[]): CorpusClient {
  const no = (what: string) => async () => {
    asked.push(what);
    throw new Error(`corpus-mcp was asked to ${what}`);
  };
  return {
    baseUrl: "http://corpus.test", kind: "corpus", name: "corpus-mcp",
    verify: async (r) => {
      asked.push(`verify ${r.book}`);
      const { CorpusError } = await import("../src/capture.js");
      throw new CorpusError(404, "corpus-mcp has no book", { error: "no-book" });
    },
    anchor: no("anchor"), dropAnchor: no("dropAnchor"), anchorChanges: async () => ({ log: "corpus-log", changes: [], last: 0 }), quotes: async () => [],
  };
}

let db: DB;
let fake: FakeReadings;
let asked: string[];
const readings = () => readingsClient({ baseUrl: "http://readings.test", fetchImpl: fake.fetch, retryDelayMs: 0 });
const options = () => ({ corpus: corpus(asked), papers: null, readings: readings(), primary: PRIMARY });
const idOf = (r: Record<string, unknown>) => (r.quote as { id: number }).id;
const workOf = (id: number) => db.prepare("SELECT work_id FROM quotes WHERE id = ?").pluck().get(id) as number;

function zoteroItem(key: string, type: string, title: string) {
  db.prepare("INSERT INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, ?, 1, ?, NULL, 0, ?)")
    .run(PRIMARY, key, type, JSON.stringify({ itemType: type, title, date: "2024", creators: [{ creatorType: "author", lastName: "Roe", firstName: "Ann" }] }));
}

beforeEach(async () => {
  db = makeStore();
  zoteroItem(WEBPAGE, "webpage", "Measured Out");
  zoteroItem(BOOK, "book", "The New Guilds");
  fake = new FakeReadings();
  asked = [];
  await refreshReadingItems(db, readings());
});

describe("telling anchors apart", () => {
  it("routes a reading's anchor to readings-mcp, before papers-mcp's zotero check", () => {
    const reading = { reading_uuid: ARTICLE, start_page: 0 };
    const paper = { zotero: { library: PRIMARY, key: "MOBB0001" }, attachment: "PDF12345" };
    const book = { calibre_uuid: "1f0e…" };
    expect([anchorService(reading), anchorService(paper), anchorService(book), anchorService(null)]).toEqual(["readings", "papers", "corpus", "corpus"]);
    // A reading's anchor that carried a zotero object (PLAN.md's first draft) is still the reading's.
    expect(isPaperAnchor({ ...reading, zotero: { library: PRIMARY, key: WEBPAGE } })).toBe(false);
    expect(isReadingAnchor(reading)).toBe(true);
    const client = (kind: "corpus" | "papers" | "readings") => ({ kind }) as CorpusClient;
    expect([keepsAnchor(client("readings"), reading), keepsAnchor(client("papers"), reading), keepsAnchor(client("corpus"), reading)]).toEqual([true, false, false]);
    expect(keepsAnchor({} as CorpusClient, book)).toBe(true);
  });
});

describe("readings-mcp's items feed", () => {
  it("keeps the readings and how each stands to Zotero, and an unchanged feed is one short request", async () => {
    expect([readingRelation(db, PRIMARY, WEBPAGE), readingRelation(db, PRIMARY, BOOK), readingRelation(db, PRIMARY, "MOBB0001")]).toEqual(["same", "excerpt_of", null]);
    expect(await refreshReadingItems(db, readings())).toEqual({ items: 3, unchanged: true });
    fake.readings = [];
    fake.etag = '"r2"';
    expect(await refreshReadingItems(db, readings())).toEqual({ items: 0, unchanged: false });
    expect(readingRelation(db, PRIMARY, WEBPAGE)).toBe(null);
    expect(getMeta(db, "readings_items_etag")).toBe('"r2"');
  });
});

describe("add_quote for a reading", () => {
  it("checks an unfiled reading's words, cites it by paragraph, keeps it on a work of its own, and leaves the anchor with readings-mcp", async () => {
    const text = "It was a quiet shift in how the work was measured";
    const r = await addQuote(db, { work: `reading:${ARTICLE}`, text }, options());
    expect(r).toMatchObject({ saved: true, status: "verified", anchored: true, book: null, reading: { reading_uuid: ARTICLE, key: `reading:${ARTICLE}` },
      position: { section: null, page_label: null, label_source: "unpaginated", paragraph: 2, end_paragraph: 2 } });
    const id = idOf(r);
    expect(getQuote(db, id)).toMatchObject({ text, status: "verified", locator: "para. 2" });
    expect(getQuote(db, id).flags).not.toContain("unpaginated");
    expect(fake.verified[0]).toEqual({ reading: `reading:${ARTICLE}`, text });
    expect(fake.anchors.get(id)).toMatchObject({ reading_uuid: ARTICLE, paragraph: 2 });
    expect(asked).toEqual([]);
    // An agent's quote comes back with the sentences around it, from readings-mcp's pages.
    expect(r.context).toMatchObject({ before: "Metrics promise clarity.", after: ", and nobody noticed. Then the numbers became the goal." });
    // The work is the reading's, unmatched, and holdings-mcp can join it to reading:<uuid>.
    const work = db.prepare("SELECT w.match, w.item_type FROM works w JOIN quotes q ON q.work_id = w.id WHERE q.id = ?").get(id);
    expect(work).toEqual({ match: "unmatched", item_type: "webpage" });
    expect(holdingsCounts(db, PRIMARY).works.find((w) => "reading_uuid" in w)).toMatchObject({ match: "unmatched", reading_uuid: ARTICLE, quotes: 1, verified: 1 });
    // cite_quote cites it by the citekey readings-mcp proposes, and the paragraph.
    expect(citeQuote(db, id)).toMatchObject({ citekey: "doe2025tyranny", pandoc: "[@doe2025tyranny, para. 2]", locator: { label: "paragraph", locator: "2" },
      warnings: [expect.stringMatching(/readings-mcp proposes for the reading/)] });
    expect(db.prepare("SELECT reason FROM history WHERE quote_id = ? AND kind = 'added'").pluck().get(id)).toMatch(/reading reading:aaaaaaaa-.* \(readings-mcp\)/);
    // A retry answers with the reading, and the place: its paragraph, as a fresh save does.
    expect(await addQuote(db, { work: `reading:${ARTICLE}`, text }, options())).toMatchObject({ saved: false, book: null, reading: { reading_uuid: ARTICLE },
      position: { section: null, page_label: null, file_page: 2, paragraph: 2, end_paragraph: 2 } });
  });

  it("cites an unfiled reading's work by readings-mcp's CSL item, kept at save and refreshed at import", async () => {
    const r = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    const id = idOf(r);
    expect(fake.cslAsked).toEqual([`reading:${ARTICLE}`]);
    expect(citeQuote(db, id)).toMatchObject({
      item_type: "journalArticle", citekey: "doe2025tyranny", pandoc: "[@doe2025tyranny, para. 3]",
      csl: { id: "doe2025tyranny", type: "article-journal", "container-title": "Journal of Measures", page: "67-72", URL: "https://example.org/tyranny" },
      warnings: [expect.stringMatching(/readings-mcp proposes for the reading/)],
    });
    // A second save doesn't ask again; the import does, and takes a citekey pinned since.
    await addQuote(db, { work: `reading:${ARTICLE}`, text: "Metrics promise clarity." }, options());
    expect(fake.cslAsked).toHaveLength(1);
    fake.readings[0] = { ...fake.readings[0], citekey: "doe2025metrics", citekey_source: "pinned" };
    fake.etag = '"pinned"';
    await refreshReadingItems(db, readings());
    expect(await refreshReadingCsl(db, readings())).toEqual({ readings: 1, kept: 1, failed: [] });
    expect(citeQuote(db, id)).toMatchObject({ citekey: "doe2025metrics", csl: { id: "doe2025metrics" }, warnings: [expect.stringMatching(/the one readings-mcp has for the reading/)] });
  });

  it("maps a readings-mcp preprint CSL item to Zotero preprint item_type", async () => {
    fake.cslType = "article";
    const r = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    expect(citeQuote(db, idOf(r))).toMatchObject({
      item_type: "preprint",
      csl: { type: "article" },
    });
  });

  it("cites an unfiled reading's work from its own record when readings-mcp's CSL item isn't kept", async () => {
    const r = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, { ...options(), readings: null });
    expect(citeQuote(db, idOf(r))).toMatchObject({ item_type: "webpage", citekey: "doe2025tyranny", csl: { id: "doe2025tyranny", type: "webpage", title: "The Tyranny of Metrics in Everyday Life" } });
    expect(citeQuote(db, idOf(r)).csl).not.toHaveProperty("container-title");
  });

  it("cites a passage across paragraphs as a span, follows its anchor there, and cites by section when the reading has headings", async () => {
    const across = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Metrics promise clarity. It was a quiet shift" }, options());
    expect(getQuote(db, idOf(across)).locator).toBe("para. 1–2");
    expect(fake.anchors.get(idOf(across))).toMatchObject({ paragraph: 1, end_paragraph: 2 });
    // The span is the anchor's own place, so the quote follows a re-anchor: a heading put above it moves it to the section.
    fake.sections[ARTICLE] = "Introduction";
    fake.changes = [{ seq: 1, quote_id: idOf(across), kind: "reanchored", status: "verified", anchor: fake.anchor(ARTICLE, 0, 0, 22, 1), at: "now" }];
    expect(await followAnchors(db, readings())).toMatchObject({ relabelled: 1 });
    expect(getQuote(db, idOf(across)).locator).toBe("sec. Introduction");
    delete fake.sections[ARTICLE];
    fake.sections[ARTICLE] = "Part I › The Problem of Scale";
    const headed = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    expect(getQuote(db, idOf(headed)).locator).toBe("sec. The Problem of Scale");
  });

  it("checks a Zotero item filed from a reading at readings-mcp, and saves the quote on the item's work", async () => {
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/${WEBPAGE}`, text: "Measurement displaces judgment" }, options());
    expect(r).toMatchObject({ saved: true, status: "verified", reading: { reading_uuid: FILED, zotero: { relation: "same" } } });
    expect(fake.verified[0]).toMatchObject({ reading: `zotero:${PRIMARY}/${WEBPAGE}` });
    expect(db.prepare("SELECT w.zotero_key FROM works w JOIN quotes q ON q.work_id = w.id WHERE q.id = ?").pluck().get(idOf(r))).toBe(WEBPAGE);
    // The Reader sends reading:<uuid> for a filed reading too: the same work.
    const again = await addQuote(db, { work: `reading:${FILED}`, text: "Filed pages read the same." }, options());
    expect(workOf(idOf(again))).toBe(workOf(idOf(r)));
  });

  it("checks a shelf book against its excerpts, keeps the quote on the book's work, and falls back to the book's own handling", async () => {
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/${BOOK}`, text: "Craft knowledge was never written down." }, options());
    expect(r).toMatchObject({ saved: true, status: "verified", reading: { reading_uuid: EXCERPT, zotero: { relation: "excerpt_of" } } });
    expect(getQuote(db, idOf(r))).toMatchObject({ locator: "p. 83" });
    const bookWork = db.prepare("SELECT id FROM works WHERE zotero_key = ?").pluck().get(BOOK);
    expect(workOf(idOf(r))).toBe(bookWork);
    expect(asked).toEqual([]);

    // A passage from another chapter: the excerpts haven't it, so corpus-mcp is asked, and with no Calibre book it's typed.
    const typed = await addQuote(db, { work: `zotero:${PRIMARY}/${BOOK}`, text: "A line from chapter nine.", page_label: "201" }, options());
    expect(typed).toMatchObject({ saved: true, status: "transcribed", warnings: expect.arrayContaining([expect.stringMatching(/excerpts of this book don't have these words/)]) });
    expect(typed).not.toHaveProperty("reading");
    expect(getQuote(db, idOf(typed))).toMatchObject({ locator: "p. 201" });
    expect(workOf(idOf(typed))).toBe(bookWork);
    expect(asked).toEqual([`verify zotero:${PRIMARY}/${BOOK}`]);

    // An excerpt with no text yet falls back too.
    fake.noText.add(EXCERPT);
    const noText = await addQuote(db, { work: `zotero:${PRIMARY}/${BOOK}`, text: "Craft knowledge was never written down, they said." }, options());
    expect(noText).toMatchObject({ status: "transcribed", warnings: expect.arrayContaining([expect.stringMatching(/excerpts of this book have no usable text/)]) });
  });

  it("graduates an unfiled reading's quotes to the Zotero item once it is filed", async () => {
    const r = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    const id = idOf(r);
    const before = workOf(id);
    zoteroItem("TYRA0001", "webpage", "The Tyranny of Metrics in Everyday Life");
    fake.readings[0] = { ...fake.readings[0], zotero: { library: PRIMARY, key: "TYRA0001", relation: "same" }, citekey_source: "zotero" };
    fake.etag = '"filed"';
    await refreshReadingItems(db, readings());
    const folds = followReadingMatches(db);
    expect(folds).toMatchObject([{ work: before, quotes: 1, to: "zotero TYRA0001" }]);
    const after = workOf(id);
    expect(db.prepare("SELECT zotero_key FROM works WHERE id = ?").pluck().get(after)).toBe("TYRA0001");
    // The old work's key still resolves, and holdings-mcp is told it was folded in.
    expect(holdingsCounts(db, PRIMARY).works.find((w) => w.work_id === after)).toMatchObject({ match: "zotero", former_work_ids: [before] });
    const more = await addQuote(db, { work: `quote:${before}`, text: "Metrics promise clarity." }, options());
    expect(workOf(idOf(more))).toBe(after);
  });

  it("follows readings readings-mcp merged: a former UUID's work takes the reading's UUID, or is folded into its work", async () => {
    const NEW = "eeeeeeee-5555-4555-8555-555555555555";
    const old = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    const oldWork = workOf(idOf(old));
    // readings-mcp merged ARTICLE into NEW: the feed lists NEW, with ARTICLE as a former UUID.
    fake.readings[0] = { ...fake.readings[0], uuid: NEW };
    const feed = fake.fetch;
    fake.fetch = async (input, init) => {
      const res = await feed(input, init);
      if (!String(input).endsWith("/api/readings/items") || res.status !== 200) return res;
      const body = (await res.json()) as { items: Record<string, unknown>[] };
      return new Response(JSON.stringify({ ...body, items: body.items.map((i) => (i.reading_uuid === NEW ? { ...i, former_uuids: [ARTICLE.toUpperCase()] } : i)) }), { headers: res.headers });
    };
    fake.etag = '"merged"';
    await refreshReadingItems(db, readings());
    expect(followReadingAliases(db)).toEqual([]);
    expect(holdingsCounts(db, PRIMARY).works.find((w) => w.work_id === oldWork)).toMatchObject({ reading_uuid: NEW });
    // A quote saved by the new UUID joins the same work.
    TEXTS[NEW] = TEXTS[ARTICLE];
    const more = await addQuote(db, { work: `reading:${NEW}`, text: "Metrics promise clarity." }, options());
    expect(workOf(idOf(more))).toBe(oldWork);

    // A work made for the former UUID after the new one had its own is folded into it.
    db.prepare("DELETE FROM work_origins WHERE kind = 'reading' AND ref = ?").run(ARTICLE);
    const stray = db.prepare("INSERT INTO works (title, authors, match, created_at, updated_at) VALUES ('Stray', '[]', 'unmatched', 'now', 'now') RETURNING id").pluck().get() as number;
    db.prepare("INSERT INTO work_origins (kind, ref, work_id) VALUES ('reading', ?, ?)").run(ARTICLE, stray);
    db.prepare("UPDATE quotes SET work_id = ? WHERE id = ?").run(stray, idOf(old));
    expect(followReadingAliases(db)).toMatchObject([{ work: stray, into: oldWork, quotes: 1 }]);
    expect(workOf(idOf(old))).toBe(oldWork);
    delete TEXTS[NEW];
  });

  it("keeps a merged reading's quotes on one work when it is named by its former UUID before the import has run", async () => {
    const NEW = "ffffffff-6666-4666-8666-666666666666";
    const old = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    // readings-mcp merges ARTICLE into NEW; the import hasn't copied the feed yet.
    fake.readings[0] = { ...fake.readings[0], uuid: NEW };
    fake.aliases[ARTICLE] = NEW;
    TEXTS[NEW] = TEXTS[ARTICLE];
    try {
      const byFormer = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Metrics promise clarity." }, options());
      expect(byFormer).toMatchObject({ reading: { reading_uuid: NEW } });
      expect(workOf(idOf(byFormer))).toBe(workOf(idOf(old)));
      // The work has the new UUID now, so the Reader's key for the merged reading finds it too.
      const byNew = await addQuote(db, { work: `reading:${NEW}`, text: "It was a quiet shift" }, options());
      expect(workOf(idOf(byNew))).toBe(workOf(idOf(old)));
      expect(db.prepare("SELECT COUNT(*) FROM works WHERE match = 'unmatched' AND id IN (SELECT work_id FROM work_origins WHERE kind = 'reading')").pluck().get()).toBe(1);
    } finally {
      delete TEXTS[NEW];
    }
  });

  it("graduates at save time when readings-mcp says the reading is filed before the import does", async () => {
    const r = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    zoteroItem("TYRA0001", "webpage", "The Tyranny of Metrics in Everyday Life");
    fake.readings[0] = { ...fake.readings[0], zotero: { library: PRIMARY, key: "TYRA0001", relation: "same" } };
    const more = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Metrics promise clarity." }, options());
    expect(workOf(idOf(more))).toBe(workOf(idOf(r)));
    expect(db.prepare("SELECT zotero_key FROM works WHERE id = ?").pluck().get(workOf(idOf(r)))).toBe("TYRA0001");
  });

  it("posts a reading's anchor again to readings-mcp only, follows its changes, and drops the anchor there on delete", async () => {
    fake.anchorErrors = [503, 503, 503];
    const r = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Then the numbers became the goal." }, options());
    const id = idOf(r);
    expect(r).toMatchObject({ anchored: false, warnings: [expect.stringMatching(/^readings-mcp didn't store the anchor/)] });
    expect(await retryAnchors(db, corpus(asked))).toEqual({ tried: 0, stored: 0 });
    expect(await retryAnchors(db, readings())).toEqual({ tried: 1, stored: 1 });
    expect(getQuote(db, id).flags).not.toContain("anchor_missing");

    // A heading added above the passage moves it from its paragraph to the section, from readings-mcp's own change numbers.
    fake.sections[ARTICLE] = "Conclusion";
    fake.changes = [{ seq: 1, quote_id: id, kind: "reanchored", status: "verified", anchor: fake.anchor(ARTICLE, 2, 0, 33), at: "now" }];
    expect(await followAnchors(db, readings())).toMatchObject({ read: 1, updated: 1, relabelled: 1 });
    expect(getQuote(db, id).locator).toBe("sec. Conclusion");
    expect([getMeta(db, "readings_anchor_log"), getMeta(db, "readings_anchor_seq")]).toEqual(["readings-log", "1"]);

    fake.changes.push({ seq: 2, quote_id: id, kind: "orphaned", status: "orphaned", anchor: null, at: "now" });
    await followAnchors(db, readings());
    expect(getQuote(db, id).flags).toContain("anchor_lost");
    expect(citeQuote(db, id).warnings).toContainEqual(expect.stringMatching(/reading's file has changed and readings-mcp/));

    expect(await deleteQuote(db, corpus(asked), id, "a test reading quote", "agent", null, readings())).toEqual({ deleted: id, anchor_dropped: true });
    expect(fake.anchors.has(id)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("saves nothing for words a reading hasn't, names the reading in errors, and refuses a reading readings-mcp doesn't have", async () => {
    const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: { data?: Record<string, unknown>; message: string }) => ({ ...e.data, message: e.message }));
    const noMatch = await failure(addQuote(db, { work: `reading:${ARTICLE}`, text: "Words the reading hasn't" }, options()));
    expect(noMatch).toMatchObject({ error: "no-match", reading: { reading_uuid: ARTICLE } });
    expect(noMatch).not.toHaveProperty("book");
    const unknown = "dddddddd-4444-4444-8444-444444444444";
    expect(await failure(addQuote(db, { work: `reading:${unknown}`, text: "Anything" }, options()))).toMatchObject({ error: "no-book" });
    expect(db.prepare("SELECT COUNT(*) FROM work_origins WHERE kind = 'reading'").pluck().get()).toBe(0);
  });

  it("saves a reading's quote transcribed, still naming the reading, when readings-mcp is off or has no text", async () => {
    const off = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Typed while readings-mcp was off.", locator: "para. 3" }, { corpus: corpus(asked), primary: PRIMARY });
    expect(off).toMatchObject({ saved: true, status: "transcribed", reading: { reading_uuid: ARTICLE, title: "The Tyranny of Metrics in Everyday Life" },
      warnings: [expect.stringMatching(/readings-mcp is off here/)] });
    expect(getQuote(db, idOf(off)).locator).toBe("para. 3");
    fake.noText.add(ARTICLE);
    const none = await addQuote(db, { work: `reading:${ARTICLE}`, text: "Typed from the printout." }, options());
    expect(none).toMatchObject({ status: "transcribed", reading: { reading_uuid: ARTICLE }, warnings: [expect.stringMatching(/the reading's text has no usable text/)] });
    expect(readingQuotes(db, ARTICLE).quotes.map((q) => q.id)).toEqual([idOf(off), idOf(none)]);
    expect(asked).toEqual([]);
  });

  it("takes a bare reading UUID, and a citekey only readings-mcp has", async () => {
    const bare = await addQuote(db, { work: ARTICLE, text: "Metrics promise clarity." }, options());
    expect(bare).toMatchObject({ status: "verified", reading: { reading_uuid: ARTICLE } });
    const byKey = await addQuote(db, { work: "doe2025tyranny", text: "Then the numbers became the goal." }, options());
    expect(workOf(idOf(byKey))).toBe(workOf(idOf(bare)));
    expect(fake.verified.map((v) => v.reading)).toEqual([`reading:${ARTICLE}`, `reading:${ARTICLE}`]);
  });
});

describe("readings-mcp's reader routes", () => {
  const serve = async (withReadings = true) => {
    const capture = { writer: () => db, corpus: corpus(asked), papers: null, readings: withReadings ? readings() : null, primary: PRIMARY };
    const server = http.createServer((req, res) => void handleCorpusQuotes(db, capture, req, res, new URL(req.url ?? "/", "http://x"), "readings"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/readings/quotes`;
    const post = (body: unknown) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { base, post, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  };

  it("saves a selection as a person's, maps an excerpt to its book's work, and lists each reading's quotes", async () => {
    fake.listed = false;
    fake.etag = '"none"';
    await refreshReadingItems(db, readings());
    const s = await serve();
    try {
      // Before the import has copied the reading: checked at readings-mcp all the same.
      const made = await s.post({ work: `reading:${EXCERPT}`, text: "Craft knowledge was never written down.", file_page: 2, by: "jo@example.org" });
      expect(made.status).toBe(201);
      const answer = (await made.json()) as { status: string; reading: { reading_uuid: string }; quote: { id: number } };
      expect(answer).toMatchObject({ status: "verified", reading: { reading_uuid: EXCERPT } });
      expect(db.prepare("SELECT zotero_key FROM works WHERE id = ?").pluck().get(workOf(answer.quote.id))).toBe(BOOK);
      expect(getQuote(db, answer.quote.id)).toMatchObject({ provenance: { channel: "reader", generative: false, by: "jo@example.org" } });
      expect(db.prepare("SELECT actor FROM history WHERE quote_id = ? AND kind = 'added'").pluck().get(answer.quote.id)).toBe("readings-mcp:jo@example.org");
      const listed = (await (await fetch(`${s.base}?reading=reading:${EXCERPT}`)).json()) as { reading: string; quotes: { id: number; anchor: { reading_uuid: string } }[]; public_site: string };
      expect(listed).toMatchObject({ reading: `reading:${EXCERPT}`, public_site: "none" });
      expect(listed.quotes.map((q) => q.id)).toEqual([answer.quote.id]);
      expect(listed.quotes[0].anchor.reading_uuid).toBe(EXCERPT);
      expect((await (await fetch(`${s.base}?reading=reading:${ARTICLE}`)).json()) as { quotes: unknown[] }).toMatchObject({ quotes: [] });
      expect((await fetch(`${s.base}?reading=nothing`)).status).toBe(400);
      // The reader saves only a reading's words.
      expect((await s.post({ work: `zotero:${PRIMARY}/${BOOK}`, text: "Anything" })).status).toBe(400);
      const miss = await s.post({ work: `reading:${EXCERPT}`, text: "Not in the chapter." });
      expect(miss.status).toBe(422);
      expect(await miss.json()).toMatchObject({ error: "no-match", reading: { reading_uuid: EXCERPT } });
    } finally {
      await s.close();
    }
  });

  it("refuses a selection when readings-mcp is off here", async () => {
    const s = await serve(false);
    try {
      const refused = await s.post({ work: `reading:${ARTICLE}`, text: "Metrics promise clarity." });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: "readings-off" });
    } finally {
      await s.close();
    }
  });
});
