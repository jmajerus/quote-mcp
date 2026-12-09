import { beforeEach, describe, expect, it } from "vitest";
import { type AnchorChange, type CorpusClient, addQuote, followAnchors, retryAnchors } from "../src/capture.js";
import http from "node:http";
import { handleCorpusQuotes, paperQuotes } from "../src/corpus-api.js";
import { deleteQuote } from "../src/edits.js";
import type { DB } from "../src/db.js";
import { getMeta } from "../src/db.js";
import { type PaperItem, hasPaper, papersClient, refreshPaperItems } from "../src/papers.js";
import { getQuote } from "../src/queries.js";
import { makeStore } from "./fixture.js";

const PRIMARY = "users/1";
const KEY = "MOBB0001";
const TEXT = "Te effect was diferent afer all, and it lasted.";

/** papers-mcp as its API answers (papers-mcp PR #6's samples), behind a fake fetch. */
class FakePapers {
  items: PaperItem[] = [{ library: PRIMARY, key: KEY, citekey: "doe2021work", indexed_at: "2026-12-06T20:00:00Z", sha256: "abc",
    pdfs: [{ attachment: "PDF12345", sha256: "abc", indexed_at: "2026-12-06T20:00:00Z" }] }];
  etag = '"v1"';
  verified: Record<string, unknown>[] = [];
  anchors = new Map<number, Record<string, unknown>>();
  anchorErrors: number[] = [];
  changes: AnchorChange[] = [];
  requests: string[] = [];
  noText = false;

  anchor(text: string, label = "348") {
    const at = TEXT.indexOf(text);
    return { zotero: { library: PRIMARY, key: KEY }, attachment: "PDF12345", sha256: "abc", start_page: 1, start_offset: at, end_page: 1, end_offset: at + text.length,
      page_label: label, end_page_label: label, section: "Discussion", prefix: TEXT.slice(Math.max(0, at - 40), at), suffix: TEXT.slice(at + text.length, at + text.length + 40), text };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    this.requests.push(`${method} ${url.pathname}`);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const json = (status: number, b: unknown, headers: Record<string, string> = {}) =>
      new Response(status === 204 || status === 304 ? null : JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });
    const item = { library: PRIMARY, key: KEY, title: "Example Paper", citekey: "doe2021work" };
    if (url.pathname === "/api/verify") {
      this.verified.push(body!);
      if (body!.item !== `zotero:${PRIMARY}/${KEY}`) return json(404, { error: "no-item" });
      if (this.noText) return json(404, { error: "no-text", item });
      const words = String(body!.text).replace(/\bThe\b/g, "Te").replace(/different/g, "diferent").replace(/after/g, "afer");
      if (!TEXT.includes(words)) return json(200, { match: false, closest: [{ attachment: "PDF12345", file_page: 2, page_label: "348", section: "Discussion", locator: "p. 348", snippet: TEXT }], item });
      return json(200, { match: true, exact: true, text: body!.text, locator: "p. 348", file_page: 2, end_file_page: 2, page_label: "348", end_page_label: "348", section: "Discussion",
        attachment: "PDF12345", anchor: { ...this.anchor(words), reading: body!.text }, item });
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
      return json(200, { log: "papers-log", changes: after, last: after.at(-1)?.seq ?? since });
    }
    if (url.pathname === "/api/papers/items") {
      if (new Headers(init?.headers).get("if-none-match") === this.etag) return json(304, null);
      return json(200, { version: 1, items: this.items }, { etag: this.etag });
    }
    return json(404, { error: "not found" });
  };
}

/** corpus-mcp, which these tests expect not to be asked about a paper. */
function idleCorpus(asked: string[]): CorpusClient {
  const no = (what: string) => async () => {
    asked.push(what);
    throw new Error(`corpus-mcp was asked to ${what}`);
  };
  return { baseUrl: "http://corpus.test", kind: "corpus", name: "corpus-mcp", verify: no("verify"), anchor: no("anchor"), dropAnchor: no("dropAnchor"),
    anchorChanges: async () => ({ log: "corpus-log", changes: [], last: 0 }), quotes: async () => [] };
}

let db: DB;
let fake: FakePapers;
let asked: string[];
const papers = () => papersClient({ baseUrl: "http://papers.test", fetchImpl: fake.fetch, retryDelayMs: 0 });
const options = () => ({ corpus: idleCorpus(asked), papers: papers(), primary: PRIMARY });

beforeEach(async () => {
  db = makeStore();
  fake = new FakePapers();
  asked = [];
  await refreshPaperItems(db, papers());
});

describe("papers-mcp's items feed", () => {
  it("keeps the items papers-mcp has indexed, and an unchanged feed is one short request", async () => {
    expect(hasPaper(db, PRIMARY, KEY)).toBe(true);
    expect(hasPaper(db, PRIMARY, "OTHER001")).toBe(false);
    expect(await refreshPaperItems(db, papers())).toEqual({ items: 1, unchanged: true });
    fake.items = [];
    fake.etag = '"v2"';
    expect(await refreshPaperItems(db, papers())).toEqual({ items: 0, unchanged: false });
    expect(hasPaper(db, PRIMARY, KEY)).toBe(false);
    expect(getMeta(db, "papers_items_etag")).toBe('"v2"');
  });
});

describe("add_quote for a paper", () => {
  it("checks the words against the paper's PDF, keeps the item, and leaves the anchor with papers-mcp", async () => {
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "The effect was different after all" }, options());
    expect(r).toMatchObject({ saved: true, status: "verified", anchored: true, book: null, item: { library: PRIMARY, key: KEY, citekey: "doe2021work" } });
    const id = (r.quote as { id: number }).id;
    expect(getQuote(db, id)).toMatchObject({ text: "The effect was different after all", status: "verified", locator: "p. 348" });
    expect(fake.verified[0]).toEqual({ item: `zotero:${PRIMARY}/${KEY}`, text: "The effect was different after all" });
    expect(fake.anchors.get(id)).toMatchObject({ zotero: { library: PRIMARY, key: KEY }, attachment: "PDF12345" });
    expect(asked).toEqual([]);
    // The sentence check reads the paper's text around the words: they end mid-sentence (", and it lasted").
    expect(JSON.parse(db.prepare("SELECT sentence FROM quotes WHERE id = ?").pluck().get(id) as string)).toMatchObject({ starts: true, ends: false, judged_by: "source" });
    // papers-mcp's reader finds it by the item.
    expect(paperQuotes(db, PRIMARY, KEY).quotes.map((q) => q.id)).toEqual([id]);
    expect(db.prepare("SELECT reason FROM history WHERE quote_id = ? AND kind = 'added'").pluck().get(id)).toMatch(/PDF of Zotero item users\/1\/MOBB0001 \(papers-mcp\)/);
  });

  it("sends an item papers-mcp hasn't indexed to corpus-mcp, and saves nothing when the paper hasn't the words", async () => {
    fake.items = [];
    fake.etag = '"none"';
    await refreshPaperItems(db, papers());
    await expect(addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "Anything" }, options())).rejects.toThrow(/corpus-mcp was asked to verify/);
    expect(fake.verified).toEqual([]);

    fake.items = new FakePapers().items;
    fake.etag = '"back"';
    await refreshPaperItems(db, papers());
    await expect(addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "Words the paper hasn't" }, options())).rejects.toThrow(/Not found in Example Paper/);
    expect(db.prepare("SELECT COUNT(*) FROM quotes WHERE text = 'Words the paper hasn''t'").pluck().get()).toBe(0);
  });

  it("posts a paper's anchor again to papers-mcp only, follows papers-mcp's changes, and drops the anchor there on delete", async () => {
    fake.anchorErrors = [503, 503, 503];
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "The effect was different after all" }, options());
    const id = (r.quote as { id: number }).id;
    expect(r).toMatchObject({ anchored: false, warnings: [expect.stringMatching(/^papers-mcp didn't store the anchor/)] });
    expect(getQuote(db, id).flags).toContain("anchor_missing");

    // corpus-mcp's retry passes a paper's anchor over; papers-mcp's posts it.
    expect(await retryAnchors(db, idleCorpus(asked))).toEqual({ tried: 0, stored: 0 });
    expect(await retryAnchors(db, papers())).toEqual({ tried: 1, stored: 1 });
    expect(getQuote(db, id).flags).not.toContain("anchor_missing");

    // A pinned page label moves the quote's page, from papers-mcp's own change numbers.
    fake.changes = [{ seq: 1, quote_id: id, kind: "reanchored", status: "verified", anchor: fake.anchor("Te effect was diferent afer all", "349"), at: "now" }];
    expect(await followAnchors(db, papers())).toMatchObject({ read: 1, updated: 1, relabelled: 1 });
    expect(getQuote(db, id).locator).toBe("p. 349");
    expect([getMeta(db, "papers_anchor_log"), getMeta(db, "papers_anchor_seq"), getMeta(db, "corpus_anchor_seq")]).toEqual(["papers-log", "1", undefined]);

    // An orphaned change from corpus-mcp's feed for this quote isn't corpus-mcp's to apply.
    const corpus = { ...idleCorpus(asked), anchorChanges: async (since: number) => ({ log: "corpus-log", changes: since < 1 ? [{ seq: 1, quote_id: id, kind: "orphaned" as const, status: null, anchor: null, at: "now" }] : [], last: 1 }) };
    await followAnchors(db, corpus);
    expect(getQuote(db, id).flags).not.toContain("anchor_lost");

    expect(await deleteQuote(db, idleCorpus(asked), id, "a test paper quote", "agent", papers())).toEqual({ deleted: id, anchor_dropped: true });
    expect(fake.anchors.has(id)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("answers a retry with the item, keeps the item for a paper with no text, and names the item, not a book, in errors", async () => {
    const args = { work: `zotero:${PRIMARY}/${KEY}`, text: "The effect was different after all", request_id: "same" };
    await addQuote(db, args, options());
    expect(await addQuote(db, args, options())).toMatchObject({ saved: false, book: null, item: { library: PRIMARY, key: KEY }, position: { page_label: "348", file_page: 2 } });

    const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: { data?: Record<string, unknown> }) => e.data);
    const noMatch = await failure(addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "Words the paper hasn't" }, options()));
    expect(noMatch).toMatchObject({ error: "no-match", item: { library: PRIMARY, key: KEY } });
    expect(noMatch).not.toHaveProperty("book");
    const mismatch = await failure(addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "and it lasted", page_label: "12" }, options()));
    expect(mismatch).toMatchObject({ error: "page-mismatch", item: { key: KEY } });
    expect(mismatch).not.toHaveProperty("book");

    fake.noText = true;
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "Typed from the printout." }, options());
    expect(r).toMatchObject({ saved: true, status: "transcribed", item: { library: PRIMARY, key: KEY }, warnings: [expect.stringMatching(/the paper's PDF has no usable text/)] });
    expect(paperQuotes(db, PRIMARY, KEY).quotes.map((q) => q.text)).toContain("Typed from the printout.");
  });

  it("verifies a stale anchor again by its item", async () => {
    fake.anchorErrors = [409];
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "The effect was different after all" }, options());
    expect(r).toMatchObject({ anchored: true });
    expect(fake.verified.map((v) => v.item)).toEqual([`zotero:${PRIMARY}/${KEY}`, `zotero:${PRIMARY}/${KEY}`]);
  });
});

describe("papers-mcp's reader route", () => {
  const serve = async (withPapers = true) => {
    const capture = { writer: () => db, corpus: idleCorpus(asked), papers: withPapers ? papers() : null, primary: PRIMARY };
    const server = http.createServer((req, res) => void handleCorpusQuotes(db, capture, req, res, new URL(req.url ?? "/", "http://x"), "papers"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/papers/quotes`;
    const post = (body: unknown) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { base, post, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  };

  it("checks a selection at papers-mcp even before the import has copied the item, and lists the paper's quotes", async () => {
    fake.items = [];
    fake.etag = '"none"';
    await refreshPaperItems(db, papers());
    expect(hasPaper(db, PRIMARY, KEY)).toBe(false);
    const s = await serve();
    try {
      const made = await s.post({ work: `zotero:${PRIMARY}/${KEY}`, text: "The effect was different after all", by: "jo@example.org" });
      expect(made.status).toBe(201);
      const answer = (await made.json()) as { status: string; item: { key: string }; quote: { id: number } };
      expect(answer).toMatchObject({ status: "verified", item: { key: KEY } });
      expect(fake.verified).toHaveLength(1);
      expect(asked).toEqual([]);
      expect(db.prepare("SELECT actor FROM history WHERE quote_id = ? AND kind = 'added'").pluck().get(answer.quote.id)).toBe("papers-mcp:jo@example.org");
      // A selection in the reader is a person's, not an agent's.
      expect(getQuote(db, answer.quote.id)).toMatchObject({ generative: false, label: `#${answer.quote.id}`, provenance: { channel: "reader", generative: false, by: "jo@example.org" } });
      const lan = (await (await s.post({ work: `zotero:${PRIMARY}/${KEY}`, text: "and it lasted", by: "LAN" })).json()) as { quote: { id: number } };
      expect(getQuote(db, lan.quote.id)).toMatchObject({ provenance: { channel: "reader", by: "lan" } });
      const listed = (await (await fetch(`${s.base}?item=zotero:${PRIMARY}/${KEY}`)).json()) as { quotes: { id: number; public: unknown }[]; public_site: string; public_site_built_at: string | null };
      expect(listed.quotes.map((q) => q.id)).toEqual([answer.quote.id, lan.quote.id]);
      // No public snapshot here, so nothing is shown; a person's quote isn't held back.
      expect(listed.quotes[0].public).toMatchObject({ shown: false, promoted: false });
      expect(listed).toMatchObject({ public_site: "none", public_site_built_at: null });
      // The reader saves only a Zotero item's words.
      expect((await s.post({ work: "main:42", text: "Anything" })).status).toBe(400);
    } finally {
      await s.close();
    }
  });

  it("refuses a selection when papers-mcp is off here", async () => {
    const s = await serve(false);
    try {
      const refused = await s.post({ work: `zotero:${PRIMARY}/${KEY}`, text: "The effect was different after all" });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: "papers-off" });
    } finally {
      await s.close();
    }
  });

  it("keeps the item on a paper's quote saved transcribed because papers-mcp is off", async () => {
    const r = await addQuote(db, { work: `zotero:${PRIMARY}/${KEY}`, text: "Typed while papers-mcp was off." }, { corpus: null, papers: null, primary: PRIMARY });
    expect(r).toMatchObject({ saved: true, status: "transcribed", item: { library: PRIMARY, key: KEY, citekey: expect.anything() } });
    expect(paperQuotes(db, PRIMARY, KEY).quotes.map((q) => q.text)).toContain("Typed while papers-mcp was off.");
  });
});
