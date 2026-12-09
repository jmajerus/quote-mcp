import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { handleCorpusQuotes, handlePublicStatus } from "../src/corpus-api.js";
import type { DB } from "../src/db.js";
import { readIntro } from "../src/intro.js";
import { stamp } from "../src/provenance.js";
import { snapshotReader } from "../src/published-sqlite.js";
import { promote, refreshSentences } from "../src/selection.js";
import { buildSnapshot } from "../src/snapshot.js";
import { makeStore } from "./fixture.js";

let db: DB;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-public-status-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** A whole-sentence quote saved by an agent (generative) or a person. */
function addQuote(text: string, generative: boolean): number {
  const work = db.prepare("SELECT id FROM works LIMIT 1").pluck().get() as number;
  const at = "2026-12-09T00:00:00.000Z";
  const id = db.prepare(`INSERT INTO quotes (kind, work_id, text, text_key, locator_kind, locator, status, grade, created_at, updated_at, provenance)
    VALUES ('quote', ?, ?, ?, 'page', '12', 'verified', 'A', ?, ?, ?) RETURNING id`).pluck()
    .get(work, text, text.toLowerCase(), at, at, JSON.stringify(stamp(generative ? "mcp" : "capture", generative, at, null))) as number;
  refreshSentences(db);
  return id;
}

/** Serves /api/papers/public over the store, with a snapshot at `file` when one is given. */
async function serve(file?: string) {
  const snapshot = file ? snapshotReader(file) : undefined;
  const server = http.createServer((req, res) => void handlePublicStatus(db, snapshot, req, res, new URL(req.url ?? "/", "http://x")));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/papers/public`;
  const post = (body: unknown) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { base, post, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const build = (file: string) => buildSnapshot(db, { level: "quotes", notes: false, intro: readIntro("# Quotes"), collections: {}, sets: [], maps: [] }, file);

beforeEach(() => {
  db = makeStore();
});

describe("/api/papers/public", () => {
  it("says which quotes the built site shows, and why the store holds the others back", async () => {
    const person = addQuote("Collaboration is a practice.", false);
    const agent = addQuote("Dante appears as blind.", true);
    const file = path.join(dir, `public-${n++}.db`);
    build(file);
    const s = await serve(file);
    try {
      const answer = (await (await s.post({ ids: [agent, person, 99999, person] })).json()) as { site: string; site_built_at: string; quotes: unknown[] };
      expect(answer.site).toBe("quotes");
      expect(answer.site_built_at).toMatch(/^\d{4}-\d\d-\d\dT/);
      // Sorted, once each, and an id with no quote here left out.
      expect(answer.quotes).toEqual([{ quote_id: person, shown: true, held: null, promoted: false }, { quote_id: agent, shown: false, held: "agent", promoted: false }]);

      // A promotion counts in the store at once, and on the site at the next build.
      promote(db, agent, "jo");
      expect((await (await fetch(`${s.base}?ids=${agent}`)).json())).toMatchObject({ quotes: [{ quote_id: agent, shown: false, held: null, promoted: true }] });
      build(file);
      expect((await (await fetch(`${s.base}?ids=${agent}`)).json())).toMatchObject({ quotes: [{ quote_id: agent, shown: true, held: null, promoted: true }] });
      // Taken back: held again, and no longer promoted.
      promote(db, agent, "jo", { undo: true });
      expect((await (await fetch(`${s.base}?ids=${agent}`)).json())).toMatchObject({ quotes: [{ quote_id: agent, shown: true, held: "agent", promoted: false }] });
    } finally {
      await s.close();
    }
  });

  it("gives a reason for a note the site doesn't share and a quote the import couldn't read, so null means the next build shows it", async () => {
    const note = addQuote("A thought of my own.", false);
    db.prepare("UPDATE quotes SET kind = 'note', comment = text WHERE id = ?").run(note);
    const unparsed = addQuote("Garbled", false);
    db.prepare("UPDATE quotes SET status = 'unparsed' WHERE id = ?").run(unparsed);
    const file = path.join(dir, `public-${n++}.db`);
    build(file);
    const s = await serve(file);
    try {
      expect((await (await s.post({ ids: [note, unparsed] })).json())).toMatchObject({
        quotes: [{ quote_id: note, shown: false, held: "note" }, { quote_id: unparsed, shown: false, held: "unparsed" }],
      });
    } finally {
      await s.close();
    }
  });

  it("answers site none with no snapshot, and refuses a body that isn't a list of quote numbers", async () => {
    const person = addQuote("Collaboration is a practice.", false);
    const s = await serve(path.join(dir, "never-built.db"));
    try {
      expect(await (await s.post({ ids: [person] })).json()).toEqual({ site: "none", site_built_at: null, quotes: [{ quote_id: person, shown: false, held: null, promoted: false }] });
      for (const body of [{}, { ids: "1,2" }, { ids: [1, -2] }, { ids: [1.5] }, [1, 2]]) expect((await s.post(body)).status).toBe(400);
      expect((await fetch(`${s.base}?ids=1,x`)).status).toBe(400);
      expect((await fetch(s.base, { method: "POST", body: "{}" })).status).toBe(415);
      expect((await fetch(s.base, { method: "DELETE" })).status).toBe(405);
    } finally {
      await s.close();
    }
  });

  it("takes every anchored quote in one request", async () => {
    addQuote("Collaboration is a practice.", false);
    const all = db.prepare("SELECT id FROM quotes ORDER BY id").pluck().all() as number[];
    const s = await serve();
    try {
      const ids = Array.from({ length: 20_000 }, (_, i) => i + 1);
      const answer = (await (await s.post({ ids })).json()) as { site: string; quotes: { quote_id: number }[] };
      expect(answer.site).toBe("none");
      expect(answer.quotes.map((q) => q.quote_id)).toEqual(all);
    } finally {
      await s.close();
    }
  });
});

describe("/api/corpus/quotes", () => {
  it("gives the public site's level and build time beside a book's quotes, and each quote's public status", async () => {
    const person = addQuote("Collaboration is a practice.", false);
    db.prepare("INSERT INTO quote_origins (kind, ref, quote_id, raw, imported_at) VALUES ('corpus', 'r1', ?, ?, '2026-12-09T00:00:00.000Z')")
      .run(person, JSON.stringify({ book: { calibre_uuid: "uuid-1" } }));
    const file = path.join(dir, `public-${n++}.db`);
    build(file);
    const snapshot = snapshotReader(file);
    const server = http.createServer((req, res) => void handleCorpusQuotes(db, undefined, req, res, new URL(req.url ?? "/", "http://x"), "corpus", snapshot));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const answer = await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/corpus/quotes?book=uuid-1`)).json();
      expect(answer).toMatchObject({ book: "uuid-1", public_site: "quotes", public_site_built_at: expect.stringMatching(/^\d{4}-/),
        quotes: [{ id: person, public: { shown: true, held: null, promoted: false } }] });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
