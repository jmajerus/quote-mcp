import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import type { Book, CorpusClient } from "../src/capture.js";
import { type DB, openDb } from "../src/db.js";
import { type PapersClient, hasPaper } from "../src/papers.js";
import type { ReadingsClient } from "../src/readings.js";
import { workRefresher } from "../src/refresh.js";
import { serveHttp } from "../src/server.js";

const PRIMARY = "users/1";
const UUID = "d57cea5d-25e3-4677-9867-822164354223";
const book = { calibre_uuid: UUID, book_id: "main:7", title: "Hiroshima", authors: ["John Hersey"], year: 1946 } as Book;
const filed = { ...book, citekey: "hersey1946hiroshima", zotero: { library: PRIMARY, key: "HERS0001" } } as Book;

let db: DB;
let work: number;
let feed: Book[];
const corpus = { booksFeed: async () => ({ etag: null, books: feed }) } as unknown as CorpusClient;
const syncItem = () => db.prepare("INSERT OR REPLACE INTO zotero_items (library, key, version, item_type, parent_key, deleted, data) VALUES (?, 'HERS0001', 1, 'book', NULL, 0, ?)")
  .run(PRIMARY, JSON.stringify({ itemType: "book", title: "Hiroshima", date: "1946", creators: [{ creatorType: "author", firstName: "John", lastName: "Hersey" }] }));
const workRow = (id: number) => db.prepare("SELECT match, zotero_key FROM works WHERE id = ?").get(id);

beforeEach(() => {
  db = openDb(":memory:");
  feed = [filed];
  work = db.prepare("INSERT INTO works (title, authors, year, item_type, match, created_at, updated_at) VALUES ('Hiroshima', '[\"John Hersey\"]', '1946', 'book', 'unmatched', 'x', 'x') RETURNING id").pluck().get() as number;
  db.prepare("INSERT INTO work_origins (kind, ref, work_id) VALUES ('calibre', ?, ?)").run(UUID, work);
});

describe("refresh on demand", () => {
  it("syncs the mirror first, then folds a work whose book was just filed", async () => {
    const refresh = workRefresher({ writer: () => db, corpus, refreshZotero: async () => void syncItem() });
    const r = await refresh();
    expect(r).toEqual({ folded: [{ work, into: expect.any(Number), title: "Hiroshima", quotes: 0 }], errors: [] });
    expect(workRow(r.folded[0]!.into)).toEqual({ match: "zotero", zotero_key: "HERS0001" });
    expect(workRow(work)).toBeUndefined();
    expect(await refresh()).toEqual({ folded: [], errors: [] });
  });

  it("reports a step that failed and still does the others", async () => {
    syncItem();
    const r = await workRefresher({ writer: () => db, corpus, refreshZotero: async () => { throw new Error("no answer"); } })();
    expect(r.errors).toEqual(["Zotero mirror: no answer"]);
    expect(r.folded).toHaveLength(1);
  });

  it("reads papers-mcp's items, so a paper it just indexed is checked there before the next import", async () => {
    const item = { library: PRIMARY, key: "PAPER001", citekey: "doe2021work" };
    let answer = async () => ({ etag: '"1"', items: [item] });
    const refresh = workRefresher({ writer: () => db, corpus: null, papers: { itemsFeed: () => answer() } as unknown as PapersClient });
    expect(hasPaper(db, PRIMARY, "PAPER001")).toBe(false);
    expect(await refresh()).toEqual({ folded: [], errors: [] });
    expect(hasPaper(db, PRIMARY, "PAPER001")).toBe(true);
    answer = async () => { throw new Error("no answer"); };
    expect(await refresh()).toEqual({ folded: [], errors: ["papers-mcp's items: no answer"] });
    expect(hasPaper(db, PRIMARY, "PAPER001")).toBe(true);
  });

  it("folds what the last feeds showed filed when a feed can't be read now", async () => {
    syncItem();
    const down = async () => { throw new Error("no answer"); };
    // Both matches were read from the feeds before, when the mirror didn't have the item yet.
    db.prepare("INSERT INTO calibre_books (calibre_uuid, book_id, data, fetched_at) VALUES (?, 'main:7', ?, 'x')").run(UUID, JSON.stringify(filed));
    const reading = db.prepare("INSERT INTO works (title, authors, item_type, match, created_at, updated_at) VALUES ('Hiroshima, a chapter', '[]', 'book', 'unmatched', 'x', 'x') RETURNING id").pluck().get() as number;
    db.prepare("INSERT INTO work_origins (kind, ref, work_id) VALUES ('reading', 'r-1', ?)").run(reading);
    db.prepare("INSERT INTO reading_items (reading_uuid, zotero_library, zotero_key, relation, data, fetched_at) VALUES ('r-1', ?, 'HERS0001', 'same', '{}', 'x')").run(PRIMARY);
    const r = await workRefresher({
      writer: () => db, corpus: { booksFeed: down } as unknown as CorpusClient, readings: { itemsFeed: down } as unknown as ReadingsClient,
    })();
    expect(r.folded.map((f) => f.work)).toEqual([work, reading]);
    expect(r.errors).toEqual(["corpus-mcp's books: no answer", "readings-mcp's items: no answer"]);
  });

  it("gives requests made during a run one more run, which sees what was filed meanwhile", async () => {
    syncItem();
    feed = [book];
    let runs = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = { booksFeed: async () => { runs++; const books = feed; if (runs === 1) await gate; return { etag: null, books }; } } as unknown as CorpusClient;
    const refresh = workRefresher({ writer: () => db, corpus: slow });
    const first = refresh();
    feed = [filed];
    const [second, third] = [refresh(), refresh()];
    release();
    expect((await first).folded).toEqual([]);
    expect((await second).folded).toHaveLength(1);
    expect(await third).toBe(await second);
    expect(runs).toBe(2);
  });

  it("answers POST /api/refresh, and only POST, where capture is set up", async () => {
    syncItem();
    const access = { lanHosts: ["127.0.0.1"] };
    const server = await serveHttp(db, { host: "127.0.0.1", port: 0, access, capture: { writer: () => db, corpus, primary: PRIMARY } });
    const bare = await serveHttp(db, { host: "127.0.0.1", port: 0, access });
    const url = (s: typeof server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/api/refresh`;
    try {
      expect((await fetch(url(server))).status).toBe(405);
      expect((await fetch(url(bare), { method: "POST" })).status).toBe(503);
      const res = await fetch(url(server), { method: "POST" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ folded: [{ work, title: "Hiroshima" }], errors: [] });
    } finally {
      await Promise.all([server, bare].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    }
  });
});
