import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { ToolError } from "./common.js";
import { type DB, NEXT_QUOTE_ID, getMeta, now, setMeta } from "./db.js";
import { type WorkCorrection, correctWork, creators } from "./import.js";
import { citedKey, citekeyOf } from "./csl.js";
import { type LocatorKind, calibreSource, chapterLocator, currentAnchor, getQuote, locatorText, parseLocator, structuralLocator } from "./queries.js";
import { gradeOfFlags } from "./parse.js";
import { type ClientSeen, corpusGenerative, readProvenance, stamp as provenanceStamp } from "./provenance.js";
import { lettersOf, quoteKey, yearOf } from "./text.js";
import { bookTexts } from "./edits.js";
import { absorbWork } from "./rematch.js";
import { syncLibrary } from "./sync.js";
import { type ApiItem, ZoteroClient, needsKey, zoteroConfig } from "./zotero.js";
import { PROMOTED, refreshSentences } from "./selection.js";
import { type ItemRef, type PapersClient, anchorService, hasPaper, keepsAnchor } from "./papers.js";
import { type ReadingRef, type ReadingsClient, keepReadingCsl, readingByCitekey, readingFiledAs, readingItem, readingKey, readingRelation, readingUuid } from "./readings.js";

/**
 * add_quote: a quote saved by an agent (docs/dev-briefs/holdings-and-quotes.md §2.1). For a work with a
 * Calibre book, corpus-mcp checks the words against the book's text first (POST /api/verify): on a
 * match the quote keeps the book's exact wording, status verified, and corpus-mcp keeps its anchor
 * (POST /api/anchors) under the new quote id; with no match nothing is saved and the closest passages
 * come back. A work with no Calibre book, or one with no usable text, is saved transcribed, as a quote
 * typed from a paper book is. An anchor that couldn't be posted leaves the quote flagged anchor_missing,
 * which retryAnchors (run after each import) posts again.
 */

export const DEFAULT_CORPUS_BASE = "http://corpus-mcp.localdomain:8000";
/** corpus-mcp's limit on a quote's words (save_quote's MAX_QUOTE). */
export const MAX_QUOTE = 2000;
const ORIGIN = "agent";
const ANCHOR_MISSING = "anchor_missing";
const ANCHOR_LOST = "anchor_lost";

/** One entry of corpus-mcp's /api/holdings/books feed. */
export interface Book {
  calibre_uuid: string; book_id: string; title: string; authors: string[]; year: string | number | null; citekey: string | null;
  /** The key corpus-mcp's citekey rule gives the book; absent when the metadata blocks one. Sent beside a real citekey too. */
  proposed_citekey?: string;
  zotero: { library: string; key: string } | null; [field: string]: unknown;
}
export type Verified =
  | { match: true; exact: boolean; text: string; locator: string | null; page_label: string | null; section: string | null; anchor: Record<string, unknown>; book: Book; restored?: Restored;
      /** Where the source's page labels come from (docs/dev-briefs/unpaginated-locators.md §3); absent from a server before Phase 0. */
      label_source?: string | null;
      /** readings-mcp's 1-based body paragraphs, for a source with no pages (src/readings.ts); null or absent elsewhere. */
      paragraph?: number | null; end_paragraph?: number | null }
  | { match: false; closest: Record<string, unknown>[]; book: Book };

/**
 * Set when corpus-mcp's verify gives the printed reading with letters its extracted text lost put back (a PDF that
 * drops the "Th" ligature: "Tis" for "This"). `text` is then that reading, and the anchor's text stays the stored
 * wording, which `stored_text` repeats.
 */
export interface Restored { kind: string; letters?: unknown; stored_text?: string }

export class CorpusError extends Error {
  /** 0 when corpus-mcp couldn't be reached. */
  constructor(readonly status: number, message: string, readonly body: Record<string, unknown> | null = null) {
    super(message);
  }
  get code(): string | undefined {
    return typeof this.body?.error === "string" ? this.body.error : undefined;
  }
}

export interface CorpusClient {
  baseUrl: string;
  /** Which service: corpus-mcp (Calibre books; the default), papers-mcp (Zotero items' PDFs, src/papers.ts), or readings-mcp (src/readings.ts). */
  kind?: "corpus" | "papers" | "readings";
  /** Its name, and what it checks words against, for messages; corpus-mcp and "the Calibre book" when unset. */
  name?: string;
  noun?: string;
  verify(request: { book: string; text: string; file_page?: number }): Promise<Verified>;
  anchor(quoteId: number, anchor: Record<string, unknown>): Promise<unknown>;
  dropAnchor(quoteId: number): Promise<void>;
  /** Changes to the anchors corpus-mcp keeps for quotes here, after change number `since` (GET /api/anchors/changes). */
  anchorChanges(since: number): Promise<AnchorChanges>;
  /** corpus-mcp's own saved quotes (GET /api/quotes), for taking them over. */
  quotes(): Promise<CorpusQuote[]>;
  /** The books feed (GET /api/holdings/books), or null when it hasn't changed since the ETag given. */
  booksFeed?(etag?: string): Promise<{ etag: string | null; books: Book[] } | null>;
  /**
   * Pages of text, numbered from 1, the Reader's way (corpus-mcp's GET /api/books/:book/pages; papers-mcp's
   * /admin/papers/:attachment/pages; readings-mcp's /admin/readings/:reading_uuid/pages). `source` is the book id, for a
   * paper the anchor's attachment, and for a reading the anchor's reading_uuid.
   */
  pages?(source: string, start: number, count: number): Promise<SourcePage[]>;
}

export interface SourcePage { page: number; text: string }

/** How long add_quote waits for the pages around a quote it has already saved. */
export const PAGES_TIMEOUT_MS = 5_000;
/** How much of the text on each side of a quote add_quote returns: this many sentences, cut to this many characters. */
const AROUND_SENTENCES = 2;
const AROUND_CHARS = 600;
/** A sentence's end: its stop, any closing quote or bracket, then space. */
const SENTENCE_END = /[.!?…]["'”’)\]]*\s+/gu;

/** What the source says just before and after a quote; null on a side where there's nothing. */
export interface Surroundings { before: string | null; after: string | null }

/**
 * The sentences just before and after a quote, from its pages and the one on each side (as the source's pages answer
 * gives them), or null when the pages it starts and ends on aren't there.
 */
export function surroundings(pages: SourcePage[], anchor: Record<string, unknown>): Surroundings | null {
  const { start_page: from, start_offset: start, end_page: to, end_offset: end } = anchor;
  if (typeof from !== "number" || typeof start !== "number" || typeof to !== "number" || typeof end !== "number") return null;
  // An anchor counts pages from 0, the pages answer from 1.
  const page = (index: number) => pages.find((p) => p.page === index + 1)?.text;
  const first = page(from), last = page(to);
  if (first === undefined || last === undefined) return null;
  // An anchor kept from before the source's text changed can point at another passage, whose sentences would mislead.
  if (typeof anchor.text === "string") {
    const there = Array.from({ length: to - from + 1 }, (_, i) => (page(from + i) ?? "").slice(i === 0 ? start : 0, from + i === to ? end : undefined)).join(" ");
    if (quoteKey(there) !== quoteKey(anchor.text)) return null;
  }
  const line = (t: string) => t.replace(/\s+/g, " ").trim();
  const ends = (t: string) => [...t.matchAll(SENTENCE_END)].map((m) => m.index + m[0].length);

  let before = line(`${page(from - 1) ?? ""}\n${first.slice(0, start)}`);
  before = before.slice(ends(before).at(-AROUND_SENTENCES) ?? 0);
  if (before.length > AROUND_CHARS) before = `…${before.slice(-AROUND_CHARS).replace(/^\S*\s/, "")}`;

  // A quote taken without its own stop leaves it here, alone: not a sentence.
  let after = line(`${last.slice(end)}\n${page(to + 1) ?? ""}`).replace(/^[.!?…"'”’)\]]+\s+/u, "");
  after = after.slice(0, ends(after)[AROUND_SENTENCES - 1]).trim();
  if (after.length > AROUND_CHARS) after = `${after.slice(0, AROUND_CHARS).replace(/\s\S*$/, "")}…`;

  return { before: before || null, after: after || null };
}

/** corpus-mcp's base URL from CORPUS_BASE, or null when it's "off". */
export function corpusConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string } | null {
  const base = env.CORPUS_BASE?.trim() || DEFAULT_CORPUS_BASE;
  return base.toLowerCase() === "off" ? null : { baseUrl: base.replace(/\/+$/, "") };
}

/**
 * corpus-mcp's API. verify, which changes nothing there, is tried once more after `retryDelayMs` when corpus-mcp can't
 * be reached or doesn't answer in time, so a short outage doesn't fail add_quote; an answer, even an error, isn't retried.
 */
export function corpusClient({ baseUrl, timeoutMs = 20_000, retryDelayMs = 3_000, fetchImpl = fetch }: { baseUrl: string; timeoutMs?: number; retryDelayMs?: number; fetchImpl?: typeof fetch }): CorpusClient {
  const request = async (method: string, path: string, payload?: unknown, ms = timeoutMs) => {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method, headers: payload === undefined ? {} : { "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(ms),
      });
    } catch (error) {
      throw new CorpusError(0, `corpus-mcp unreachable at ${baseUrl}: ${(error as Error).message}`);
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) throw new CorpusError(res.status, `corpus-mcp ${method} ${path} answered ${res.status}${body?.error ? `: ${body.error}` : ""}`, body);
    return body as never;
  };
  return {
    baseUrl, kind: "corpus", name: "corpus-mcp", noun: "the Calibre book",
    booksFeed: async (etag) => {
      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}/api/holdings/books`, { headers: etag ? { "if-none-match": etag } : {}, signal: AbortSignal.timeout(timeoutMs * 3) });
      } catch (error) {
        throw new CorpusError(0, `corpus-mcp unreachable at ${baseUrl}: ${(error as Error).message}`);
      }
      if (res.status === 304) {
        await res.body?.cancel();
        return null;
      }
      const body = (await res.json().catch(() => null)) as { books?: Book[] } | null;
      if (!res.ok || !Array.isArray(body?.books)) throw new CorpusError(res.status, `corpus-mcp GET /api/holdings/books answered ${res.status}`, body as Record<string, unknown> | null);
      return { etag: res.headers.get("etag"), books: body.books };
    },
    verify: async (r) => {
      try {
        return await request("POST", "/api/verify", r);
      } catch (error) {
        if (!(error instanceof CorpusError) || error.status !== 0) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        return request("POST", "/api/verify", r);
      }
    },
    anchor: (quoteId, anchor) => request("POST", "/api/anchors", { quote_id: quoteId, anchor }),
    anchorChanges: (since) => request("GET", `/api/anchors/changes?since=${since}`),
    pages: async (book, start, count) => ((await request("GET", `/api/books/${encodeURIComponent(book)}/pages?start=${start}&count=${count}`, undefined, PAGES_TIMEOUT_MS)) as { pages: SourcePage[] }).pages,
    // corpus-mcp gives at most 200 a page; read on until total.
    quotes: async () => {
      const all: CorpusQuote[] = [];
      for (;;) {
        const page = (await request("GET", `/api/quotes?limit=200&offset=${all.length}`)) as { total: number; quotes: CorpusQuote[] };
        all.push(...page.quotes);
        if (!page.quotes.length || all.length >= page.total) return all;
      }
    },
    dropAnchor: async (quoteId) => {
      try {
        await request("DELETE", `/api/anchors/${quoteId}`);
      } catch (error) {
        if (!(error instanceof CorpusError && error.status === 404)) throw error;
      }
    },
  };
}

/** A writable connection to the store, opened on first use; the server's own stays read-only. */
export function storeWriter(file: string): () => DB {
  let db: DB | undefined;
  return () => {
    if (!db) {
      db = new Database(file, { fileMustExist: true });
      db.pragma("busy_timeout = 30000");
      db.pragma("foreign_keys = ON");
    }
    return db;
  };
}

// --- Works ---------------------------------------------------------------------------------------

/** A work key that names nothing in the Zotero mirror, which a sync may bring in. */
export class MirrorMiss extends ToolError {}

interface Item { library: string; key: string; data: ApiItem["data"] & Record<string, unknown> }

/** A Zotero item in the mirror by citekey or bare item key, the primary library first. */
function itemByKey(db: DB, key: string, primary: string | null): Item | undefined {
  const name = citedKey(key);
  const row = db.prepare(`SELECT library, key, data FROM zotero_items WHERE deleted = 0 AND parent_key IS NULL
    AND (json_extract(data, '$.citationKey') = @key OR json_extract(data, '$.extra') LIKE @extra OR key = @key)
    ORDER BY library = @primary DESC LIMIT 1`).get({ key: name, extra: `%Citation Key: ${name}%`, primary }) as { library: string; key: string; data: string } | undefined;
  return row && { library: row.library, key: row.key, data: JSON.parse(row.data) };
}

function item(db: DB, library: string, key: string): Item | undefined {
  const row = db.prepare("SELECT data FROM zotero_items WHERE library = ? AND key = ? AND deleted = 0").get(library, key) as { data: string } | undefined;
  return row && { library, key, data: JSON.parse(row.data) };
}

/** A Zotero item as papers-mcp would name it, from the mirror and the copy of papers-mcp's items feed. */
function paperRef(db: DB, library: string, key: string): ItemRef {
  const data = item(db, library, key)?.data;
  const listed = db.prepare("SELECT json_extract(data, '$.citekey') FROM paper_items WHERE library = ? AND key = ?").pluck().get(library, key) as string | null | undefined;
  return { library, key, title: typeof data?.title === "string" ? data.title : "", citekey: (data && citekeyOf(data)) ?? listed ?? null };
}

/** The store's work for a Zotero item, if it has one. */
function knownZoteroWork(db: DB, library: string, key: string): number | undefined {
  return db.prepare(`SELECT id FROM works WHERE zotero_library = ? AND zotero_key = ?
    UNION ALL SELECT work_id FROM work_origins WHERE kind = 'zotero' AND ref = ? LIMIT 1`).pluck().get(library, key, `${library}:${key}`) as number | undefined;
}

/** The store's work for a Calibre book not in Zotero, if add_quote made one. */
function knownCalibreWork(db: DB, uuid: string): number | undefined {
  // Whatever case either side spells the UUID in; an exact spelling first, should two origins differ only in case.
  return db.prepare("SELECT work_id FROM work_origins WHERE kind = 'calibre' AND ref = ? COLLATE NOCASE ORDER BY ref = ? DESC LIMIT 1").pluck().get(uuid, uuid) as number | undefined;
}

/** The work for a Zotero item the capture page chose, made from the mirror when the store has none yet. */
export function workFromMirror(db: DB, ref: string): number {
  const named = /^zotero:((?:users|groups)\/\d+)\/([A-Z0-9]{8})$/i.exec(ref.trim());
  if (!named) throw new ToolError(`"${ref}" isn't a Zotero item.`);
  return zoteroWork(db, named[1]!, named[2]!.toUpperCase());
}

/** The work for a Zotero item, made from the mirror when the store has none yet. */
function zoteroWork(db: DB, library: string, key: string): number {
  const id = knownZoteroWork(db, library, key);
  if (id !== undefined) return id;
  const it = item(db, library, key);
  if (!it) throw new MirrorMiss(`zotero:${library}/${key} isn't in the Zotero mirror yet; the next import (every 30 minutes) brings it in.`);
  const stamp = now();
  const work = db.prepare(`INSERT INTO works (title, authors, year, item_type, isbn, url, zotero_library, zotero_key, match, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'zotero', ?, ?) RETURNING id`).pluck()
    .get(it.data.title ?? "(untitled)", JSON.stringify(creators(it.data)), yearOf(it.data.date), it.data.itemType, it.data.ISBN || null, it.data.url || null, library, key, stamp, stamp) as number;
  db.prepare("INSERT OR IGNORE INTO work_origins (kind, ref, work_id) VALUES ('zotero', ?, ?)").run(`${library}:${key}`, work);
  return work;
}

/** The work for a Calibre book not in Zotero: unmatched, found again by its Calibre UUID. */
function calibreWork(db: DB, book: Book): number {
  const id = knownCalibreWork(db, book.calibre_uuid);
  if (id !== undefined) return id;
  const stamp = now();
  const work = db.prepare(`INSERT INTO works (title, authors, year, item_type, match, created_at, updated_at) VALUES (?, ?, ?, 'book', 'unmatched', ?, ?) RETURNING id`)
    .pluck().get(book.title, JSON.stringify(book.authors ?? []), book.year == null ? null : String(book.year), stamp, stamp) as number;
  db.prepare("INSERT INTO work_origins (kind, ref, work_id) VALUES ('calibre', ?, ?)").run(book.calibre_uuid, work);
  return work;
}

/**
 * The work for the Calibre book corpus-mcp checked against. Once corpus-mcp matches the book to a Zotero item (it was
 * filed, and its citekey pinned), that item's work; a work made for the book before then is folded into it, so one
 * book's quotes stay on one work.
 */
function bookWork(db: DB, book: Book): number {
  if (!book.zotero) return calibreWork(db, book);
  const id = zoteroWork(db, book.zotero.library, book.zotero.key);
  const earlier = book.calibre_uuid ? knownCalibreWork(db, book.calibre_uuid) : undefined;
  if (earlier !== undefined && earlier !== id) foldInto(db, earlier, id, book.zotero.library, book.zotero.key, "add_quote");
  return id;
}

/** Folds a Calibre book's unmatched (or ambiguous) work into the Zotero item's work corpus-mcp matched the book to. */
function foldInto(db: DB, from: number, into: number, library: string, key: string, actor: string,
  reason = `matched through corpus-mcp: its Calibre book is filed in Zotero as ${library}/${key}`): { title: string; was: string; quotes: number } | null {
  const w = db.prepare("SELECT title, match FROM works WHERE id = ?").get(from) as { title: string; match: string } | undefined;
  if (!w || w.match === "zotero") return null;
  const is = `zotero ${key}`;
  const quotes = db.transaction(() => absorbWork(db, from, into, { stamp: now(), actor, was: w.match, is, reason }))();
  return { title: w.title, was: w.match, quotes };
}

export interface CalibreFold { work: number; into: number; title: string; from: string; to: string; quotes: number }

/**
 * Folds each work made for a Calibre book not in Zotero into the work for the Zotero item corpus-mcp now matches that
 * book to (its books feed, kept in calibre_books), so quotes saved before the book was filed join those saved after,
 * and cite_quote cites them from Zotero. The old work's id keeps resolving (absorbWork). An item the mirror hasn't
 * synced yet waits for the next run.
 */
export function followCalibreMatches(db: DB, actor = "import"): CalibreFold[] {
  const rows = db.prepare(`SELECT w.id, json_extract(c.data, '$.zotero.library') AS library, json_extract(c.data, '$.zotero.key') AS key
    FROM works w JOIN work_origins o ON o.work_id = w.id AND o.kind = 'calibre' JOIN calibre_books c ON c.calibre_uuid = o.ref
    WHERE w.match != 'zotero' AND json_extract(c.data, '$.zotero.key') IS NOT NULL ORDER BY w.id`).all() as { id: number; library: string; key: string }[];
  const folds: CalibreFold[] = [];
  for (const r of rows) {
    let into: number;
    try {
      into = zoteroWork(db, r.library, r.key);
    } catch (error) {
      if (error instanceof MirrorMiss) continue;
      throw error;
    }
    const f = foldInto(db, r.id, into, r.library, r.key, actor);
    if (f) folds.push({ work: r.id, into, title: f.title, from: f.was, to: `zotero ${r.key}`, quotes: f.quotes });
  }
  return folds;
}

/** The store's work for a reading not filed in Zotero, if add_quote made one (or the work it was folded into since). */
function knownReadingWork(db: DB, uuid: string): number | undefined {
  return db.prepare("SELECT work_id FROM work_origins WHERE kind = 'reading' AND ref = ? COLLATE NOCASE LIMIT 1").pluck().get(uuid) as number | undefined;
}

/** A Zotero item type for a reading's work, by its format, for cite_quote's CSL until it's filed. */
const READING_TYPES: Record<string, string> = { html: "webpage", htm: "webpage", epub: "book" };

/** The work for a reading not in Zotero: unmatched, found again by its reading UUID. */
function unfiledReadingWork(db: DB, ref: Pick<ReadingRef, "reading_uuid" | "title" | "authors" | "year" | "format">): number {
  const uuid = ref.reading_uuid.toLowerCase();
  const id = knownReadingWork(db, uuid);
  if (id !== undefined) return id;
  const stamp = now();
  const work = db.prepare(`INSERT INTO works (title, authors, year, item_type, match, created_at, updated_at) VALUES (?, ?, ?, ?, 'unmatched', ?, ?) RETURNING id`)
    .pluck().get(ref.title || "(untitled)", JSON.stringify(ref.authors ?? []), ref.year == null ? null : String(ref.year), READING_TYPES[ref.format ?? ""] ?? "document", stamp, stamp) as number;
  db.prepare("INSERT INTO work_origins (kind, ref, work_id) VALUES ('reading', ?, ?)").run(uuid, work);
  return work;
}

/**
 * The work for a reading readings-mcp checked against. A reading filed in Zotero ("same") has its item's work, and an
 * excerpt ("excerpt_of") its shelf book's; a work made for the reading before it was filed is folded into that one,
 * so its quotes graduate as a Calibre book's do. An unfiled reading has a work of its own, keyed by its UUID.
 */
function readingWork(db: DB, ref: ReadingRef, named?: string): number {
  // A reading named by a UUID readings-mcp has since merged into this one: the work made for that UUID is this reading's.
  adoptReadingAliases(db, ref.reading_uuid, [named, ...(ref.former_uuids ?? [])], "add_quote");
  if (!ref.zotero) return unfiledReadingWork(db, ref);
  const { library, key, relation } = ref.zotero;
  const id = zoteroWork(db, library, key);
  const earlier = knownReadingWork(db, ref.reading_uuid);
  if (earlier !== undefined && earlier !== id) foldInto(db, earlier, id, library, key, "add_quote", readingFoldReason(ref.zotero));
  return id;
}

const readingFoldReason = (z: { library: string; key: string; relation: string }) =>
  z.relation === "excerpt_of" ? `matched through readings-mcp: the reading is an excerpt of Zotero item ${z.library}/${z.key}`
  : `matched through readings-mcp: the reading is filed in Zotero as ${z.library}/${z.key}`;

/**
 * Folds each work made for a reading not in Zotero into the Zotero item's work readings-mcp now links the reading to (its
 * items feed, kept in reading_items): the item it was filed as, or the shelf book it is an excerpt of. The old work's
 * id keeps resolving (absorbWork). An item the mirror hasn't synced yet waits for the next run.
 */
export function followReadingMatches(db: DB, actor = "import"): CalibreFold[] {
  const rows = db.prepare(`SELECT w.id, r.zotero_library AS library, r.zotero_key AS key, r.relation
    FROM works w JOIN work_origins o ON o.work_id = w.id AND o.kind = 'reading' JOIN reading_items r ON r.reading_uuid = o.ref
    WHERE w.match != 'zotero' AND r.zotero_key IS NOT NULL ORDER BY w.id`).all() as { id: number; library: string; key: string; relation: string }[];
  const folds: CalibreFold[] = [];
  for (const r of rows) {
    let into: number;
    try {
      into = zoteroWork(db, r.library, r.key);
    } catch (error) {
      if (error instanceof MirrorMiss) continue;
      throw error;
    }
    const f = foldInto(db, r.id, into, r.library, r.key, actor, readingFoldReason(r));
    if (f) folds.push({ work: r.id, into, title: f.title, from: f.was, to: `zotero ${r.key}`, quotes: f.quotes });
  }
  return folds;
}

/**
 * Gives a reading's work the UUID readings-mcp now has for it, when readings-mcp merged readings (an items-feed entry's
 * former_uuids): a work made for a former UUID takes the reading's own UUID too, or, when the reading already has a
 * work, is folded into it. Run before followReadingMatches, which then graduates the work as the reading's.
 */
export function followReadingAliases(db: DB, actor = "import"): ReadingAliasFold[] {
  const rows = db.prepare(`SELECT r.reading_uuid AS uuid, json_group_array(f.value) AS former FROM reading_items r, json_each(r.data, '$.former_uuids') f
    WHERE json_type(r.data, '$.former_uuids') = 'array' GROUP BY r.reading_uuid ORDER BY r.reading_uuid`).all() as { uuid: string; former: string }[];
  return rows.flatMap((r) => adoptReadingAliases(db, r.uuid, JSON.parse(r.former) as string[], actor));
}

export interface ReadingAliasFold { work: number; into: number; title: string; quotes: number }

/**
 * Gives a reading the works made for UUIDs readings-mcp has merged into it: a former UUID's work takes the reading's own
 * UUID too, or, when the reading already has a work, is folded into it. Nothing for a UUID with no work here.
 */
function adoptReadingAliases(db: DB, uuid: string, aliases: (string | null | undefined)[], actor: string): ReadingAliasFold[] {
  const self = uuid.toLowerCase();
  const formers = [...new Set(aliases.filter((a): a is string => typeof a === "string" && a.trim() !== "").map((a) => a.trim().toLowerCase()))].filter((a) => a !== self);
  if (!formers.length) return [];
  return db.transaction(() => formers.flatMap((former): ReadingAliasFold[] => {
    const from = knownReadingWork(db, former);
    if (from === undefined) return [];
    const into = knownReadingWork(db, self);
    if (into === undefined) {
      db.prepare("INSERT OR IGNORE INTO work_origins (kind, ref, work_id) VALUES ('reading', ?, ?)").run(self, from);
      return [];
    }
    if (into === from) return [];
    const w = db.prepare("SELECT title, match FROM works WHERE id = ?").get(from) as { title: string; match: string };
    const to = db.prepare("SELECT match, zotero_key FROM works WHERE id = ?").get(into) as { match: string; zotero_key: string | null };
    const quotes = absorbWork(db, from, into, { stamp: now(), actor, was: w.match, is: to.match === "zotero" ? `zotero ${to.zotero_key}` : to.match,
      reason: `readings-mcp merged reading ${former} into reading ${self}` });
    return [{ work: from, into, title: w.title, quotes }];
  }))();
}

/** A reading as readings-mcp would name it, from the copy of its items feed and the store's work, for a quote saved transcribed. */
function readingRef(db: DB, uuid: string): ReadingRef {
  const it = readingItem(db, uuid);
  const work = knownReadingWork(db, uuid);
  const w = work === undefined ? undefined : db.prepare("SELECT title, authors, year FROM works WHERE id = ?").get(work) as { title: string; authors: string; year: string | null } | undefined;
  return { reading_uuid: uuid, key: readingKey(uuid), zotero: it?.zotero ?? null, title: it?.title ?? w?.title ?? "", authors: w ? (JSON.parse(w.authors) as string[]) : [],
    year: w?.year ?? null, citekey: it?.citekey ?? null, citekey_source: it?.citekey_source ?? null, format: it?.format ?? null, coverage: it?.coverage ?? null, excerpt_range: it?.excerpt_range ?? null };
}

/**
 * What a work key names here, and what to ask corpus-mcp for. Keys: quote:<work id>, zotero:<library>/<key>,
 * a citekey or Zotero item key, or a Calibre book (main:42, or its UUID), which only corpus-mcp knows.
 */
interface Target {
  /** The work, made when the store has none yet; absent for a Calibre book only corpus-mcp can place. */
  work?: () => number;
  /** The work the store already has, looked up without making one. */
  known?: number;
  book: string | null;
  label: string;
  /** The Zotero item, when the key names one: papers-mcp is asked about it when it has the item's PDF. */
  item?: { library: string; key: string };
  /** The reading's UUID, when the key names one (reading:<uuid>): readings-mcp is asked about it. */
  reading?: string;
}

function target(db: DB, key: string, primary: string | null): Target {
  const k = key.trim();
  const quote = /^quote:(\d+)$/.exec(k);
  if (quote) {
    const id = db.prepare(`SELECT id FROM works WHERE id = ? UNION ALL SELECT work_id FROM work_origins WHERE kind = 'work' AND ref = ? LIMIT 1`)
      .pluck().get(Number(quote[1]), quote[1]) as number | undefined;
    if (id === undefined) throw new ToolError(`No work ${k}.`);
    const w = db.prepare("SELECT match, zotero_library, zotero_key FROM works WHERE id = ?").get(id) as { match: string; zotero_library: string | null; zotero_key: string | null };
    if (w.match === "zotero" && w.zotero_library && w.zotero_key) {
      return { work: () => id, known: id, book: bookKey(db, w.zotero_library, w.zotero_key, primary), label: k, item: { library: w.zotero_library, key: w.zotero_key } };
    }
    // A work add_quote made for a Calibre book not in Zotero is checked against that book again; one made for a reading, against the reading.
    const uuid = db.prepare("SELECT ref FROM work_origins WHERE kind = 'calibre' AND work_id = ? LIMIT 1").pluck().get(id) as string | undefined;
    const reading = uuid ? undefined : db.prepare("SELECT ref FROM work_origins WHERE kind = 'reading' AND work_id = ? LIMIT 1").pluck().get(id) as string | undefined;
    return { work: () => id, known: id, book: uuid ?? null, label: k, ...(reading ? { reading: reading.toLowerCase() } : {}) };
  }
  if (/^reading:/i.test(k)) {
    const uuid = readingUuid(k);
    if (!uuid) throw new ToolError(`"${k}" isn't a reading key: reading:<uuid>, as find_work gives it.`);
    return readingTarget(db, uuid, k);
  }
  const zotero = /^zotero:((?:users|groups)\/\d+)\/([A-Z0-9]{8})$/i.exec(k);
  if (zotero) {
    const [library, itemKey] = [zotero[1], zotero[2].toUpperCase()];
    return { work: () => zoteroWork(db, library, itemKey), known: knownZoteroWork(db, library, itemKey), book: bookKey(db, library, itemKey, primary), label: k, item: { library, key: itemKey } };
  }
  const it = itemByKey(db, k, primary);
  if (it) return { work: () => zoteroWork(db, it.library, it.key), known: knownZoteroWork(db, it.library, it.key), book: bookKey(db, it.library, it.key, primary), label: k, item: { library: it.library, key: it.key } };
  // A Calibre book's UUID names the work add_quote made for it, if any; otherwise, and for a book id, corpus-mcp says which work it is.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(k)) {
    const known = knownCalibreWork(db, k);
    // A bare UUID readings-mcp lists, and no Calibre book's work here has, is the reading's.
    if (known === undefined && readingItem(db, k)) return readingTarget(db, k.toLowerCase(), k);
    return { ...(known !== undefined ? { work: () => known, known } : {}), book: k, label: k };
  }
  if (/^[\w-]+:\d+$/.test(k)) return { book: k, label: k };
  // A citekey only readings-mcp has (an unfiled reading's pinned or proposed key).
  const byCitekey = readingByCitekey(db, k);
  if (byCitekey) return readingTarget(db, byCitekey.reading_uuid.toLowerCase(), k);
  throw new MirrorMiss(`No work for "${k}": pass a key from find_work (quote:<id> or zotero:<library>/<key>), a citekey, a Zotero item key, or a Calibre book id.`);
}

/**
 * A reading's target: its work is the Zotero item's when readings-mcp's items feed says it's filed or an excerpt, else
 * the one add_quote made for it. A reading this store has never seen, while readings-mcp is off, can't be placed.
 */
function readingTarget(db: DB, uuid: string, label: string): Target {
  const it = readingItem(db, uuid);
  const z = it?.zotero;
  const known = z ? knownZoteroWork(db, z.library, z.key) : knownReadingWork(db, uuid);
  const work = () => {
    if (z) return zoteroWork(db, z.library, z.key);
    if (known !== undefined) return known;
    if (it) return unfiledReadingWork(db, { reading_uuid: uuid, title: it.title, authors: [], year: null, format: it.format });
    throw new ToolError(`${label} isn't a reading readings-mcp has listed here yet, and readings-mcp couldn't place it. Nothing was saved.`, { error: "no-book" });
  };
  return { work, ...(known !== undefined ? { known } : {}), book: null, label, reading: uuid };
}

/** How to name a Zotero item to corpus-mcp: by item, in the library it mirrors; by citekey from another. */
function bookKey(db: DB, library: string, key: string, primary: string | null): string {
  if (!primary || library === primary) return `zotero:${library}/${key}`;
  const it = item(db, library, key);
  return (it && citekeyOf(it.data)) ?? `zotero:${library}/${key}`;
}

// --- Saving --------------------------------------------------------------------------------------

export interface AddQuoteArgs {
  work: string;
  text: string;
  /** The number printed on the page ("211", "211-212"), the one to cite. Checked against where corpus-mcp finds the passage. */
  page_label?: string;
  /** The 1-based position in the book's file, as corpus-mcp's read_book shows it: where its check starts looking. Not citable. */
  file_page?: number;
  /**
   * A locator other than a printed page, for a work with no text to check against: "chap. 3", "sec. Introduction",
   * "para. 4", "Kindle loc. 208" (or "p. 44"). For a verified quote the source's place is used, and this only warns when it differs.
   */
  locator?: string;
  /**
   * Deprecated: page_label, as add_quote took it before file_page and page_label were named. Also where corpus-mcp starts
   * looking when file_page isn't given, and not checked against the passage found.
   */
  page?: string;
  /** For a chapter in an edited volume, the chapter's author ("Dewandre, Nicole"), cited beside the volume's editors. */
  chapter_author?: string;
  comment?: string;
  tags?: string[];
  /** Makes a retry return the quote the first call saved. */
  request_id?: string;
  /**
   * A quote an agent saved that these words lengthen: its words must be a run of the new text, which is checked against
   * the book as any add_quote's is. That quote then takes the longer text and the new anchor, keeping its number, tags,
   * and history, instead of a second quote being saved. Refused for a quote a person saved, edited, or promoted.
   */
  extends?: number;
}

export interface AddQuoteOptions {
  corpus: CorpusClient | null; primary?: string | null; actor?: string;
  /** papers-mcp, which checks a Zotero item's words when it has indexed the item's PDF (src/papers.ts); null or absent when off. */
  papers?: PapersClient | null;
  /**
   * Set by papers-mcp's reader (POST /api/papers/quotes): the selection is from a paper papers-mcp has, so it's checked
   * there even before the import has copied papers-mcp's items feed; refused when papers-mcp is off or the work isn't a Zotero item.
   */
  papersReader?: boolean;
  /** readings-mcp, which checks a reading's words (src/readings.ts); null or absent when off. */
  readings?: ReadingsClient | null;
  /**
   * Set by readings-mcp's reader (POST /api/readings/quotes): the selection is from a reading (reading:<uuid>), checked
   * there whatever the copy of its items feed says; refused when readings-mcp is off or the work isn't a reading.
   */
  readingsReader?: boolean;
  /**
   * Set by corpus-mcp's, papers-mcp's, and readings-mcp's readers (src/corpus-api.ts): a person selected the words in a book or paper, so
   * the quote is stamped as a person's (channel reader, generative false), by the person the reader names, as the
   * capture page's are, rather than as an agent's add_quote.
   */
  reader?: boolean;
  /**
   * Where the quote came from: an agent (the default), corpus-mcp's own quotes taken over by importCorpusQuotes,
   * or the capture page, where a person speaks a paper book's quote. A capture is saved transcribed and isn't
   * checked against a Calibre text: speech is a draft the person corrects, and a near miss would otherwise save nothing.
   */
  origin?: "agent" | "corpus" | "capture";
  /** Kept with the origin, beside the request: corpus-mcp's record of a quote taken over. */
  source?: Record<string, unknown>;
  /** Who's behind the request, for the quote's provenance stamp: the signed-in person, and what an MCP client presented. */
  caller?: { by?: string | null; client?: ClientSeen };
  /**
   * Brings the Zotero mirror up to date, for a work filed in Zotero since the last import (zoteroRefresher).
   * Resolves to a note when part of it failed, which add_quote adds to a work still missing.
   */
  refreshZotero?: () => Promise<string | undefined | void>;
}

/**
 * Refreshes the Zotero mirror on demand: asks holdings-mcp to refresh its copy first when QUOTE_ZOTERO_API is
 * that copy, then syncs each library from its stored version, as the import does. Concurrent calls share one
 * run. holdings-mcp's answer doesn't stop the sync: its copy may have the item already, and its errors cover
 * feeds other than Zotero. Nothing is held while it waits. Undefined when Zotero isn't set up.
 */
export function zoteroRefresher(writer: () => DB, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): (() => Promise<string | undefined>) | undefined {
  let config: ReturnType<typeof zoteroConfig>;
  try {
    config = zoteroConfig(env);
  } catch {
    return undefined;
  }
  const sources = [...new Set([config.library, ...(env.QUOTE_ZOTERO_SOURCES ?? "").split(",").map((s) => s.trim()).filter(Boolean)])];
  let running: Promise<string | undefined> | undefined;
  const run = async () => {
    const notes: string[] = [];
    if (!needsKey(config.apiBase)) {
      const url = new URL("/api/refresh", config.apiBase);
      try {
        const res = await fetchImpl(url, { method: "POST", signal: AbortSignal.timeout(60_000) });
        await res.body?.cancel();
        if (!res.ok) notes.push(`holdings-mcp answered ${res.status} to the refresh`);
      } catch (error) {
        notes.push(`holdings-mcp didn't answer the refresh: ${(error as Error).message}`);
      }
    }
    for (const library of sources) {
      try {
        await syncLibrary(writer(), new ZoteroClient({ ...config, library, timeoutMs: 30_000 }), library);
      } catch (error) {
        notes.push(`${library} didn't sync: ${(error as Error).message}`);
      }
    }
    return notes.length ? `${notes.join("; ")}, so the mirror may be behind` : undefined;
  };
  return () => (running ??= run().finally(() => { running = undefined; }));
}

/** Tags resolve to concepts by label, then alternative label, then slug, ignoring case, as the import does. */
export function conceptOf(db: DB, tag: string): number | null {
  const t = tag.toLowerCase();
  const rows = db.prepare("SELECT id, slug, label, alt_labels FROM concepts WHERE status != 'retired'").all() as { id: number; slug: string; label: string; alt_labels: string }[];
  return rows.find((c) => c.label.toLowerCase() === t)?.id ?? rows.find((c) => (JSON.parse(c.alt_labels) as string[]).some((a) => a.toLowerCase() === t))?.id
    ?? rows.find((c) => c.slug === t)?.id ?? null;
}

/** Where corpus-mcp starts looking: the page, or the first of a range ("211-212"). */
const pageOf = (page: string | undefined) => {
  const m = /^\s*(\d+)\s*(?:[-–]\s*\d+\s*)?$/.exec(page ?? "");
  return m && Number(m[1]) >= 1 ? Number(m[1]) : undefined;
};

/** A printed page as given ("p. 211", "211-212") without its "p." and with an en dash, for comparing. */
const labelOf = (label: string) => label.trim().replace(/^pp?\.\s*/i, "").replace(/\s*[-–]\s*/, "–");

/**
 * The pages a request names, from add_quote's arguments: the printed page to cite or keep (page_label, or the
 * deprecated page), where corpus-mcp starts looking (file_page, or page's number when there's no file_page), and
 * which of them to check against the passage it finds (those given by their own names).
 */
interface Pages { label: string | undefined; hint: number | undefined; checkLabel: boolean; checkFile: boolean; locator?: string }

function pagesOf(args: AddQuoteArgs): Pages {
  const label = args.page_label?.trim() || undefined;
  const legacy = args.page?.trim() || undefined;
  if (args.file_page !== undefined && !(Number.isInteger(args.file_page) && args.file_page >= 1)) {
    throw new ToolError(`file_page is a position in the book's file from 1, as read_book shows it; ${JSON.stringify(args.file_page)} isn't one. Nothing was saved.`, { error: "bad-request" });
  }
  if (label && legacy && labelOf(label) !== labelOf(legacy)) {
    throw new ToolError(`page (deprecated; it means page_label here) is ${JSON.stringify(legacy)} but page_label is ${JSON.stringify(label)}. Pass page_label alone. Nothing was saved.`, { error: "page-mismatch" });
  }
  const locator = args.locator?.trim() || undefined;
  // A page given as locator ("p. 44") is a page_label, checked as one.
  const asPage = !label && !legacy && locator && parseLocator(locator).kind === "page" ? parseLocator(locator).value ?? undefined : undefined;
  return { label: label ?? legacy ?? asPage, hint: args.file_page ?? (label ? undefined : pageOf(legacy)), checkLabel: label !== undefined || asPage !== undefined,
    checkFile: args.file_page !== undefined, ...(locator && !asPage ? { locator } : {}) };
}

/** Whether a printed page given ("211", "211-212") falls on the pages the passage was found on. */
function sameLabel(given: string, start: string, end: string | null): boolean {
  const [gs, ge = gs] = labelOf(given).split("–");
  const [fs, fe] = [start.trim(), (end ?? start).trim()];
  const nums = [gs, ge, fs, fe].map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  if (nums.every((n) => !Number.isNaN(n))) return nums[0] <= nums[3] && nums[1] >= nums[2];
  return [gs, ge].some((g) => [fs, fe].some((f) => g.toLowerCase() === f.toLowerCase()));
}

/** The file pages (1-based) an anchor spans, when it says. */
function filePages(anchor: Record<string, unknown>): { start: number; end: number } | null {
  const s = anchor.start_page, e = anchor.end_page;
  if (typeof s !== "number") return null;
  return { start: s + 1, end: (typeof e === "number" ? e : s) + 1 };
}

interface Plan {
  status: "verified" | "transcribed"; work: number; text: string; locatorKind: LocatorKind; locator: string | null; section: string | null;
  position: { section: string | null; page_label: string | null; file_page: number | null; label_source?: string | null; paragraph?: number; end_paragraph?: number } | null;
  /** What the caller is told about the place chosen (a page given that the source doesn't print, a file_page off by one). */
  warnings?: string[];
  /** Flags the place sets: unverified_page, page_disagrees, unpaginated (docs/dev-briefs/unpaginated-locators.md §6.4). */
  flags?: string[]; anchor: Record<string, unknown> | null; book: Book | null; exact: boolean; note: string;
  /** corpus-mcp's restoration of lost letters, kept with the origin beside the reading it gave (src/edits.ts bookText). */
  restored?: Restored;
  /** The Zotero item papers-mcp checked the words against, in place of a Calibre book. */
  item?: ItemRef;
  /** The reading readings-mcp checked the words against, in place of a Calibre book. */
  reading?: ReadingRef;
}

/** Which service a plan's words were checked by, as its anchor's (src/papers.ts anchorService). */
const planService = (plan: Plan) => (plan.item ? "papers" : plan.reading ? "readings" : "corpus");
/** Whose wording a verified plan's text is, for warnings. */
const wordingOf = (plan: Plan) => (plan.item ? "the paper's" : plan.reading ? "the reading's" : "the book's");

/**
 * Whether readings-mcp checks a target's words, by the copy of its items feed: a reading (reading:<uuid>), a Zotero item
 * a reading is filed as, or a shelf book with excerpts there. A book's excerpts may not hold the passage, so a book
 * falls back to its own handling (corpus-mcp, or a typed quote) when readings-mcp hasn't the words (fallback).
 */
function readingRoute(db: DB, t: Target): { key: string; fallback: boolean } | null {
  if (t.reading) return { key: readingKey(t.reading), fallback: false };
  if (!t.item) return null;
  const relation = readingRelation(db, t.item.library, t.item.key);
  return relation ? { key: `zotero:${t.item.library}/${t.item.key}`, fallback: relation === "excerpt_of" } : null;
}

/**
 * Saves an agent's quote: verified against the Calibre book when there is one, else transcribed. Returns the
 * quote, or throws ToolError when nothing was saved (no match, several books, an unknown work).
 */
export async function addQuote(db: DB, args: AddQuoteArgs, o: AddQuoteOptions): Promise<Record<string, unknown>> {
  const answer = await addQuoteRefreshing(db, args, o);
  // For an agent: a person who selected the words in a reader has the page in front of them.
  if ((o.origin ?? ORIGIN) !== ORIGIN || o.reader) return answer;
  return { ...answer, ...(await contextOf(db, (answer.quote as { id: number }).id, o)) };
}

async function addQuoteRefreshing(db: DB, args: AddQuoteArgs, o: AddQuoteOptions): Promise<Record<string, unknown>> {
  try {
    return await addQuoteOnce(db, args, o);
  } catch (error) {
    // A work filed in Zotero since the last import: bring the mirror up to date and try once more.
    // Tried whatever the refresh says; what it couldn't do is added only to a work still missing.
    if (!(error instanceof MirrorMiss) || !o.refreshZotero) throw error;
    let note: string | undefined;
    try {
      note = (await o.refreshZotero()) || undefined;
    } catch (refresh) {
      note = `the refresh failed: ${(refresh as Error).message}`;
    }
    try {
      return await addQuoteOnce(db, args, o);
    } catch (again) {
      if (again instanceof MirrorMiss && note) throw new MirrorMiss(`${again.message} (Refreshing the mirror just now: ${note}.)`);
      throw again;
    }
  }
}

async function addQuoteOnce(db: DB, args: AddQuoteArgs, o: AddQuoteOptions): Promise<Record<string, unknown>> {
  const text = args.text?.trim() ?? "";
  if (!text) throw new ToolError("The quote has no text.");
  if (text.length > MAX_QUOTE) throw new ToolError(`The quote is ${text.length} characters; the limit is ${MAX_QUOTE}. Quote less, or save two.`);
  const requestId = args.request_id?.trim() || randomUUID();
  const origin = o.origin ?? ORIGIN;
  const earlier = alreadySaved(db, origin, requestId);
  if (earlier) return earlier;

  const primary = o.primary ?? null;
  const t = target(db, args.work, primary);
  // A retry of words already saved returns them without asking corpus-mcp again. corpus-mcp's own quotes are
  // checked anyway: one whose words are already here is taken over (save), which needs the fresh anchor.
  // Not when lengthening, which names the quote itself (extend compares the words after the check).
  const same = t.known !== undefined && origin !== "corpus" && args.extends === undefined ? alreadySaved(db, origin, requestId, t.known, text) : undefined;
  if (same) return same;
  const spoken = origin === "capture";
  // A Zotero item whose PDF papers-mcp has indexed is checked there; a reading at readings-mcp; anything else by corpus-mcp.
  if (o.papersReader && !t.item) throw new ToolError(`papers-mcp's reader saves quotes from a Zotero item; ${t.label} isn't one. Nothing was saved.`, { error: "bad-request" });
  if (o.papersReader && !o.papers) throw new ToolError("papers-mcp is off here (PAPERS_BASE), so a paper's words can't be checked. Nothing was saved.", { error: "papers-off" });
  if (o.readingsReader && !t.reading) throw new ToolError(`readings-mcp's reader saves quotes from a reading (reading:<uuid>); ${t.label} isn't one. Nothing was saved.`, { error: "bad-request" });
  if (o.readingsReader && !o.readings) throw new ToolError("readings-mcp is off here (READINGS_BASE), so a reading's words can't be checked. Nothing was saved.", { error: "readings-off" });
  // A paper is a Zotero item papers-mcp has indexed (its items feed, as the import copied it), or any item its reader sends.
  const paper = !spoken && t.item && (o.papersReader || hasPaper(db, t.item.library, t.item.key)) ? t.item : null;
  // A reading, or a Zotero item readings-mcp holds, unless it's a paper: papers-mcp comes first.
  const reading = !spoken && !paper ? readingRoute(db, t) : null;
  let source = spoken ? null : paper && o.papers ? o.papers : reading && o.readings ? o.readings : o.corpus;
  // Lengthening a saved quote: refused before corpus-mcp is asked, when the quote isn't one an agent may lengthen.
  const extending = args.extends !== undefined ? extendable(db, args.extends, origin, o.reader) : null;
  const pages = pagesOf(args);
  let plan: Plan;
  if (reading?.fallback && o.readings) {
    // A shelf book's excerpts: readings-mcp first, then the book's own handling when they haven't the words.
    const tried = await planQuote(db, { ...t, book: reading.key }, text, pages, o.readings).catch((error: unknown) => {
      if (error instanceof ToolError && error.data?.error === "no-match") return null;
      throw error;
    });
    if (tried?.status === "verified") plan = tried;
    else {
      source = o.corpus;
      plan = await planQuote(db, t, text, pages, source);
      plan.warnings = [`readings-mcp's excerpts of this book ${tried ? "have no usable text" : "don't have these words"}, so ${plan.status === "verified" ? "corpus-mcp checked them against the Calibre book" : "they weren't checked there"}.`,
        ...(plan.warnings ?? [])];
    }
  } else {
    plan = await planQuote(db, paper && o.papers ? { ...t, book: `zotero:${paper.library}/${paper.key}` } : reading && o.readings ? { ...t, book: reading.key } : t, text, pages, source, spoken);
  }
  // A paper's quote saved transcribed (papers-mcp off, or without the item or its text) still names the item, so the reader finds it.
  if (paper && plan.status === "transcribed" && !plan.item) plan.item = paperRef(db, paper.library, paper.key);
  // So does a reading's, by the reading: the one named, or the one filed as the item.
  if (reading && !reading.fallback && plan.status === "transcribed" && !plan.reading) {
    const uuid = t.reading ?? (t.item ? readingFiledAs(db, t.item.library, t.item.key)?.reading_uuid.toLowerCase() : undefined);
    if (uuid) plan.reading = readingRef(db, uuid);
  }
  if (extending) return extend(db, extending, args, plan, requestId, o.actor ?? origin, origin, source);

  const saving = save(db, args, plan, requestId, o.actor ?? origin, origin, o.source, o.caller, o.reader);
  if (typeof saving !== "number" && !("takenOver" in saving)) return saving;
  const takenOver = typeof saving !== "number";
  const id = typeof saving === "number" ? saving : (saving.takenOver as number);
  // A reading not yet in Zotero is cited by readings-mcp's CSL item: kept now, so cite_quote has it before the next import.
  if (plan.reading && !plan.reading.zotero && o.readings) await keepCslOnce(db, o.readings, plan.reading.reading_uuid);
  let anchored = false;
  const warnings: string[] = [];
  if (plan.anchor && source) {
    anchored = await postAnchor(db, source, id, plan.anchor, hintOf(args));
    if (!anchored) warnings.push(`${source.name ?? "corpus-mcp"} didn't store the anchor; the quote is flagged anchor_missing and the next import posts it again.`);
  }
  if (takenOver) return { saved: false, taken_over: true, reason: "The work already had these words; corpus-mcp's quote was joined to it.", anchored, warnings, ...sourceOf(db, id), book: plan.book, quote: getQuote(db, id) };
  if (plan.status === "verified" && !plan.exact) warnings.push(`The text is ${wordingOf(plan)} wording, which differs from what was sent (quote marks, spacing, or case).`);
  if (plan.status === "transcribed") warnings.push(plan.note);
  warnings.push(...(plan.warnings ?? []));
  const alike = startsAlike(db, plan.work, plan.text, id);
  if (alike.length) warnings.push(`Quote ${alike.join(" and quote ")} of this work begins with the same words.${origin === ORIGIN && !o.reader ? " To lengthen a saved quote rather than save another, pass its number as extends." : ""}`);
  return { saved: true, status: plan.status, anchored, warnings, book: plan.book, ...(plan.item ? { item: plan.item } : {}), ...(plan.reading ? { reading: plan.reading } : {}),
    ...(plan.position ? { position: plan.position } : {}), quote: getQuote(db, id) };
}

/** Keeps a reading's CSL item when none is kept yet; best effort, since the quote is saved and each import tries again. */
async function keepCslOnce(db: DB, readings: ReadingsClient, uuid: string): Promise<void> {
  if (db.prepare("SELECT 1 FROM reading_csl WHERE reading_uuid = ?").get(uuid)) return;
  await keepReadingCsl(db, readings, uuid).catch(() => false);
}

/** What add_quote asks of an agent, beside the sentences around the quote. */
const READ_ALONE = "Read the quote without these sentences. Is it still the author's own view, complete, and clear about what it refers to? If not, lengthen it: add_quote with the longer text and extends set to this quote's number.";

/**
 * What the book or paper says just before and after a verified quote, for the agent that chose it to judge whether it
 * reads correctly alone, whether its add_quote saved the quote or found it saved already. That judgment is the agent's:
 * nothing here guesses at it. Only for a quote an agent may lengthen, since that's what it asks: one a person saved,
 * edited, or promoted has been judged. Best effort, since the quote is saved: nothing when the pages can't be read.
 */
async function contextOf(db: DB, id: number, o: AddQuoteOptions): Promise<{ context?: Surroundings & { ask: string } }> {
  const q = extendRow(db, id);
  const anchor = currentAnchor(db, id);
  if (!q || whyNotExtendable(q) || !anchor) return {};
  const service = anchorService(anchor);
  const source = service === "papers" ? o.papers : service === "readings" ? o.readings : o.corpus;
  const ref = service === "papers" ? anchor.attachment : service === "readings" ? anchor.reading_uuid : calibreSource(db, id)?.book.book_id;
  if (!source?.pages || typeof ref !== "string" || typeof anchor.start_page !== "number" || typeof anchor.end_page !== "number") return {};
  try {
    // From the page before the quote's first to the one after its last, numbered from 1.
    const first = Math.max(anchor.start_page, 1);
    const around = surroundings(await source.pages(ref, first, anchor.end_page + 2 - first + 1), anchor);
    return around && (around.before || around.after) ? { context: { ...around, ask: READ_ALONE } } : {};
  } catch {
    return {};
  }
}

/**
 * The Calibre book a saved quote was checked against, and its position there (both names), for add_quote's answer; for
 * a paper, the Zotero item papers-mcp checked it against, and for a reading the reading readings-mcp did, and its
 * position, with book null, as a fresh save answers.
 */
export function sourceOf(db: DB, id: number): { book: Record<string, unknown> | null; item?: ItemRef; reading?: ReadingRef;
  position?: NonNullable<ReturnType<typeof calibreSource>>["position"] & { paragraph?: number; end_paragraph?: number } } {
  const s = calibreSource(db, id);
  if (s) return { book: s.book, ...(s.position ? { position: s.position } : {}) };
  const raw = db.prepare(`SELECT raw FROM quote_origins WHERE quote_id = ? AND kind IN ('agent', 'corpus')
    AND (json_extract(raw, '$.item') IS NOT NULL OR json_extract(raw, '$.reading') IS NOT NULL) ORDER BY imported_at DESC, rowid DESC LIMIT 1`).pluck().get(id) as string | undefined;
  if (!raw) return { book: null };
  const r = JSON.parse(raw) as { item?: ItemRef; reading?: ReadingRef;
    position?: { section: string | null; page_label: string | null; file_page?: number | null; paragraph?: number; end_paragraph?: number } };
  const a = currentAnchor(db, id);
  // A reading's paragraphs, the newest anchor's when it has them (readings-mcp re-anchors), as section and file_page are.
  const para = typeof a?.paragraph === "number" ? { paragraph: a.paragraph, end_paragraph: typeof a.end_paragraph === "number" ? a.end_paragraph : a.paragraph }
    : a?.paragraph === null ? {}
    : typeof r.position?.paragraph === "number" ? { paragraph: r.position.paragraph, end_paragraph: r.position.end_paragraph ?? r.position.paragraph } : {};
  const position = r.position ? { section: a?.section !== undefined ? a.section : r.position.section, page_label: r.position.page_label,
    file_page: typeof a?.start_page === "number" ? a.start_page + 1 : (r.position.file_page ?? null), ...para } : null;
  return { book: null, ...(r.item ? { item: r.item } : {}), ...(r.reading ? { reading: r.reading } : {}), ...(position ? { position } : {}) };
}

/** The quote this request id, or these words for this work, already saved, as add_quote returns it. */
function alreadySaved(db: DB, origin: string, requestId: string, work?: number, text?: string): Record<string, unknown> | undefined {
  const byRequest = db.prepare("SELECT quote_id FROM quote_origins WHERE kind = ? AND ref = ?").pluck().get(origin, requestId) as number | undefined;
  if (byRequest !== undefined) return { saved: false, reason: "This request_id already saved this quote.", ...sourceOf(db, byRequest), quote: getQuote(db, byRequest) };
  if (work === undefined || text === undefined) return undefined;
  const byWords = sameWords(db, work, text);
  return byWords !== undefined ? { saved: false, reason: "The work already has this quote.", ...sourceOf(db, byWords), quote: getQuote(db, byWords) } : undefined;
}

/**
 * The work's quotes that may begin as these words do, or these as they do, by their keys. A key is the first 120 letters
 * from a to z, so one in another script is short or empty: a key that begins another counts, and the caller compares.
 */
function maybeAlike(db: DB, work: number, text: string): { id: number; text: string }[] {
  return db.prepare(`SELECT id, text FROM quotes WHERE work_id = @work AND kind = 'quote'
    AND (substr(@key, 1, length(text_key)) = text_key OR substr(text_key, 1, length(@key)) = @key) ORDER BY id`).all({ work, key: quoteKey(text) }) as { id: number; text: string }[];
}

/**
 * The work's quote, other than `except`, that has these words, whatever their case, spacing, and punctuation; as the
 * quote is, or as its source has it (a person may have added [brackets]).
 */
export function sameWords(db: DB, work: number, text: string, except?: number): number | undefined {
  const words = lettersOf(text);
  return maybeAlike(db, work, text).find((q) => q.id !== except && [q.text, ...bookTexts(db, q.id, q.text)].some((t) => lettersOf(t) === words))?.id;
}

/** The work's quotes, other than `except`, whose first 120 letters, in any script, are these words'. */
function startsAlike(db: DB, work: number, text: string, except: number): number[] {
  const start = (t: string) => Array.from(lettersOf(t)).slice(0, 120).join("");
  const words = start(text);
  return words ? maybeAlike(db, work, text).filter((q) => q.id !== except && start(q.text) === words).map((q) => q.id) : [];
}

/** Where corpus-mcp starts looking for a request's passage: its file_page, or the deprecated page's number. */
const hintOf = (args: AddQuoteArgs | undefined) => (args ? (args.file_page ?? (args.page_label?.trim() ? undefined : pageOf(args.page))) : undefined);

export async function planQuote(db: DB, t: Target, text: string, pages: Pages, corpus: CorpusClient | null, spoken = false): Promise<Plan> {
  // A transcribed quote's place is the one given: a page, or a chapter, section, paragraph, or Kindle location.
  const given = parseLocator(pages.locator ?? pages.label ?? null);
  const transcribed = (work: number, note: string, book: Book | null = null, item?: ItemRef): Plan =>
    ({ status: "transcribed", work, text, locatorKind: given.kind, locator: given.value, section: null, position: null, anchor: null, book, exact: true, ...(item ? { item } : {}),
      note: pages.checkFile ? `${note} file_page wasn't used: it's a place in a Calibre book's file, and the words weren't checked against one.` : note });
  // Spoken on the capture page: the words are what was heard, corrected by the person, not a passage to prove against a file.
  if (spoken) {
    if (!t.work) throw new ToolError(`${t.label} isn't a work in the store. Choose the book on the capture page.`);
    return transcribed(t.work(), "Saved transcribed: spoken from the book, not checked against a text.");
  }
  if (!t.book || !corpus) {
    if (!t.work) throw new ToolError(`${t.label} is a Calibre book with no work here yet, and corpus-mcp, which would say which work it is, is off (CORPUS_BASE). Pass the work's key from find_work instead.`);
    return transcribed(t.work(), t.reading ? "Saved transcribed: readings-mcp is off here (READINGS_BASE), so the words weren't checked against the reading."
      : t.book ? "Saved transcribed: corpus-mcp is off here, so the words weren't checked against the book." : "Saved transcribed: the work has no Calibre book to check against.");
  }
  const kind = corpus.kind ?? "corpus";
  const papers = kind === "papers", readings = kind === "readings";
  const name = corpus.name ?? "corpus-mcp", noun = corpus.noun ?? "the Calibre book";
  let v: Verified;
  try {
    v = await corpus.verify({ book: t.book, text, ...(pages.hint ? { file_page: pages.hint } : {}) });
  } catch (error) {
    if (!(error instanceof CorpusError)) throw error;
    if (error.code === "no-book") {
      // A reading readings-mcp doesn't have is a key that names nothing; a Zotero item it doesn't hold still has its work.
      if (!t.work || (readings && t.reading)) throw new ToolError(`${name} has no ${papers ? "paper" : readings ? "reading" : "book"} ${t.label}.`, { error: "no-book" });
      return transcribed(t.work(), `Saved transcribed: there's no ${papers ? "PDF" : readings ? "reading" : "Calibre book"} of this work to check the words against.`);
    }
    if (error.code === "no-text") {
      // papers-mcp names the item, which is the target's own; readings-mcp the reading, which places the work; corpus-mcp the book, which may.
      const book = papers || readings ? undefined : (error.body?.book as Book | undefined);
      const ref = readings ? (error.body?.reading as ReadingRef | undefined) : undefined;
      const plan = transcribed(book ? bookWork(db, book) : ref ? readingWork(db, ref, t.reading) : t.work!(), `Saved transcribed: ${noun} has no usable text to check the words against.`, book ?? null,
        papers ? (error.body?.item as ItemRef | undefined) : undefined);
      return ref ? { ...plan, reading: ref } : plan;
    }
    if (error.code === "ambiguous") {
      const books = (error.body?.books as (Book | ItemRef | ReadingRef)[] | undefined) ?? [];
      const keyOf = (b: Book | ItemRef | ReadingRef) => ("book_id" in b ? b.book_id : "reading_uuid" in b ? b.key || readingKey(b.reading_uuid) : `zotero:${b.library}/${b.key}`);
      // readings-mcp names no readings when the key itself is ambiguous (a citekey two items share): its message says why.
      if (!books.length && typeof error.body?.message === "string") throw new ToolError(`${name}: ${error.body.message} Nothing was saved.`, { error: "ambiguous", books });
      throw new ToolError(`${t.label} names ${books.length} ${papers ? "Zotero items" : readings ? "readings" : "Calibre books"}; pass one's key as work: ${books.map((b) => `${keyOf(b)} (${b.title}${"year" in b && b.year ? `, ${b.year}` : ""})`).join("; ")}. Nothing was saved.`, { error: "ambiguous", books });
    }
    throw new ToolError(`${error.message}. Nothing was saved; try again.`, { error: "corpus-unavailable" });
  }
  // A paper's errors name its Zotero item, as papers-mcp did; a reading's, its reading; a book's, its Calibre book.
  const ref = readings ? (v as unknown as { reading: ReadingRef }).reading : undefined;
  const source = papers ? { item: (v as unknown as { item: ItemRef }).item } : ref ? { reading: ref } : { book: v.book };
  if (!v.match) {
    throw new ToolError(`Not found in ${v.book.title} (${v.book.book_id}). Nothing was saved. The closest passages: ${JSON.stringify(v.closest)}`,
      { error: "no-match", message: `Not found in ${v.book.title} (${v.book.book_id}). Nothing was saved.`, closest: v.closest, ...source });
  }
  const files = filePages(v.anchor);
  const place = placeOf(pages, v, files, name, source);
  // The work comes from the book corpus-mcp matched, unless the caller named it and the book isn't in Zotero; a paper's
  // is its item's; a reading's is the Zotero item it's filed as or an excerpt of, else its own.
  const work = ref ? readingWork(db, ref, t.reading) : v.book.zotero ? bookWork(db, v.book) : t.work ? t.work() : calibreWork(db, v.book);
  const item = papers ? (v as unknown as { item: ItemRef }).item : undefined;
  const paragraph = typeof v.paragraph === "number" ? { paragraph: v.paragraph, end_paragraph: typeof v.end_paragraph === "number" ? v.end_paragraph : v.paragraph } : {};
  return { status: "verified", work, text: v.text, locatorKind: place.kind, locator: place.value, section: place.kind === "page" ? null : v.section,
    position: { section: v.section, page_label: v.page_label, file_page: files?.start ?? null, ...("label_source" in v ? { label_source: v.label_source ?? null } : {}), ...paragraph },
    anchor: v.anchor, book: item || ref ? null : v.book, exact: v.exact, note: "", warnings: place.warnings, flags: place.flags,
    ...(v.restored ? { restored: v.restored } : {}), ...(item ? { item } : {}), ...(ref ? { reading: ref } : {}) };
}

/** Label sources whose labels are printed page numbers, which may be cited as "p. N" (docs/dev-briefs/unpaginated-locators.md §3). */
export const PRINTED_SOURCES = ["pinned", "pdf", "inferred", "zotero_pages"] as const;
/** Printed numbering a person pinned or the PDF declares: it overrides a page the caller gives. */
const AUTHORITATIVE = ["pinned", "pdf"];

interface Place { kind: LocatorKind; value: string | null; warnings: string[]; flags: string[] }

/**
 * The place in a source with no printed page here: its chapter or section, from the section path; else, for a reading
 * with no headings above the passage, its body paragraph ("para. 4", "para. 4–5"); else none.
 */
function structuralPlace(section: string | null | undefined, paragraph?: number | null, endParagraph?: number | null): Pick<Place, "kind" | "value"> {
  const s = structuralLocator(section);
  if (s) return { kind: s.kind, value: s.value };
  if (typeof paragraph === "number" && paragraph >= 1) return { kind: "paragraph", value: pageSpan(String(paragraph), typeof endParagraph === "number" ? String(endParagraph) : null) };
  return { kind: "none", value: null };
}

/**
 * Where a verified passage is cited: once the words match, the quote is saved; pagination only chooses the
 * locator and adds warnings and flags. docs/dev-briefs/unpaginated-locators.md §6.1:
 *   pinned, pdf            the source's printed page; a page given that differs is overridden, with a warning.
 *   inferred, zotero_pages the source's page, unless a page given differs: that is kept, flagged page_disagrees.
 *   unpaginated            its chapter or section (a page given isn't used); none at all is flagged unpaginated.
 *   file                   a page given is kept, else the chapter or section; flagged unverified_page.
 * A server that doesn't send label_source may send file positions as page_label, so then a page given that
 * disagrees with a non-null page_label is still refused (page-mismatch), as before.
 */
function placeOf(pages: Pages, v: Extract<Verified, { match: true }>, files: { start: number; end: number } | null, name = "corpus-mcp",
  source: Record<string, unknown> = { book: v.book }): Place {
  const warnings: string[] = [];
  const flags: string[] = [];
  const endLabel = typeof v.anchor.end_page_label === "string" ? v.anchor.end_page_label : null;
  const given = pages.checkLabel ? pages.label : undefined;
  const span = (a: string | number, b: string | number) => (a === b ? `${a}` : `${a}–${b}`);
  // The file_page given only says where to start looking: the passage is saved where it was found.
  if (pages.checkFile && files && (pages.hint! < files.start || pages.hint! > files.end)) {
    warnings.push(`Passage was found on file_page ${span(files.start, files.end)} (hint was file_page ${pages.hint}); saved at file_page ${files.start}.`);
  }
  const printed = v.page_label ? (v.locator?.replace(/^pp?\.\s*/, "") ?? pageSpan(v.page_label, endLabel)) : null;
  const disagrees = given !== undefined && v.page_label !== null && !sameLabel(given, v.page_label, endLabel);
  const label_source = "label_source" in v && typeof v.label_source === "string" ? v.label_source : null;
  const structural = () => {
    const s = structuralPlace(v.section, v.paragraph, v.end_paragraph);
    return { ...s, located: locatorText(s.kind, s.value) ?? "the work, without a page" };
  };
  const done = (p: Pick<Place, "kind" | "value">): Place => {
    // A chapter, section, or paragraph given for a verified passage is only a claim: the source's place is used.
    const claimed = pages.locator ? parseLocator(pages.locator) : null;
    if (claimed && claimed.kind !== "page" && !(claimed.kind === p.kind && claimed.value === p.value)) {
      const used = locatorText(p.kind, p.value) ?? "the work, without a page";
      warnings.push(`The source places this passage at ${used}, not ${pages.locator}; saved as ${used}.`);
    }
    return { kind: p.kind, value: p.value, warnings, flags };
  };

  if (label_source === "unpaginated" || (label_source === null && v.page_label === null)) {
    const s = structural();
    if (given !== undefined) warnings.push(`This source has no printed page numbers, so page_label ${JSON.stringify(given)} was not used; located as ${s.located}.`);
    if (!s.value) flags.push("unpaginated");
    return done(s);
  }
  if (label_source === null) {
    // An older server: its page_label may be a file position, so a disagreement can't be settled here.
    if (!disagrees) return done({ kind: "page", value: printed });
    const found = `${files ? `file_page ${span(files.start, files.end)}` : "an unknown file_page"} and page_label ${JSON.stringify(span(v.page_label!, endLabel ?? v.page_label!))}`;
    throw new ToolError(`${name} found the passage in ${v.book.title} (${v.book.book_id}) at ${found}, but page_label ${JSON.stringify(given)} was given. Nothing was saved. file_page is the position in the book's file (read_book's page); page_label is the number printed on the page, the one to cite. Pass the right one, or leave it out.`,
      { error: "page-mismatch", given: { page_label: given }, found: { file_page: files?.start ?? null, page_label: v.page_label, section: v.section }, ...source });
  }
  if (label_source === "file") {
    flags.push("unverified_page");
    if (given !== undefined) {
      warnings.push(`Kept your page_label ${JSON.stringify(given)} because this PDF's page numbering isn't pinned yet; run pin_page_labels so future quotes get it automatically.`);
      return done({ kind: "page", value: labelOf(given) });
    }
    const s = structural();
    warnings.push(`This PDF's printed page numbering hasn't been verified, so the quote is located as ${s.located}, not by its file position. Check a page with render_page, then pin_page_labels (file_page and page_label), or pin_page_labels unpaginated: true.`);
    return done(s);
  }
  // Printed numbering: pinned, pdf, inferred, zotero_pages (or a source this build doesn't know, taken as printed).
  if (printed === null) {
    if (given !== undefined) {
      warnings.push(`This page has no printed label in the source; kept your page_label ${JSON.stringify(given)}.`);
      return done({ kind: "page", value: labelOf(given) });
    }
    return done(structural());
  }
  if (!disagrees) return done({ kind: "page", value: printed });
  if (AUTHORITATIVE.includes(label_source)) {
    warnings.push(`Source prints p. ${printed}, not p. ${labelOf(given!)}; saved as p. ${printed}.`);
    return done({ kind: "page", value: printed });
  }
  flags.push("page_disagrees");
  warnings.push(`The source's numbering (${label_source}) puts this on p. ${printed}; kept your p. ${labelOf(given!)}. Pin the numbering with pin_page_labels if p. ${printed} is right.`);
  return done({ kind: "page", value: labelOf(given!) });
}

/**
 * Saves the quote, or returns the one a concurrent call with this request id, or these words, saved first. One
 * of corpus-mcp's quotes whose words the work already has is taken over instead: the quote gains the corpus
 * origin and its tags, keeps its own text, and is flagged anchor_missing until the new anchor is posted.
 */
function save(db: DB, args: AddQuoteArgs, plan: Plan, requestId: string, actor: string, origin: string, source?: Record<string, unknown>, caller?: AddQuoteOptions["caller"], reader = false): number | Record<string, unknown> {
  const stamp = now();
  // An agent's add_quote is generative whether or not its client could be named; the capture page is a person's.
  const provenance = JSON.stringify(origin === "capture" ? provenanceStamp("capture", false, stamp, caller?.by ?? actor)
    : reader ? provenanceStamp("reader", false, stamp, caller?.by ?? "lan")
    : origin === "corpus" ? provenanceStamp("corpus-mcp", corpusGenerative(source), stamp, (source?.created_by as string | null) ?? null)
    : provenanceStamp("mcp", true, stamp, caller?.by ?? null, caller?.client));
  const flags = placeFlags(plan);
  const comment = commentOf(plan, args.comment);
  const raw = originRaw(args, plan, requestId, source);
  return db.transaction((): number | Record<string, unknown> => {
    if (origin === "corpus") {
      const has = db.prepare("SELECT id FROM quotes WHERE work_id = ? AND text_key = ? LIMIT 1").pluck().get(plan.work, quoteKey(plan.text)) as number | undefined;
      if (has !== undefined && alreadySaved(db, origin, requestId) === undefined) return takeOver(db, has, args, plan, requestId, actor, origin, raw, stamp);
    }
    const earlier = alreadySaved(db, origin, requestId, plan.work, plan.text);
    if (earlier) return earlier;
    const id = db.prepare(`INSERT INTO quotes (id, kind, work_id, text, text_key, locator_kind, locator, chapter_author, comment, status, grade, flags, created_at, created_by, updated_at, updated_by, provenance)
      VALUES (${NEXT_QUOTE_ID}, 'quote', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).pluck()
      .get(plan.work, plan.text, quoteKey(plan.text), plan.locator ? plan.locatorKind : "none", plan.locator, args.chapter_author?.trim() || null, comment, plan.status,
        gradeOfFlags(plan.flags ?? []), JSON.stringify(flags), stamp, actor, stamp, actor, provenance) as number;
    db.prepare("INSERT INTO quote_origins (kind, ref, quote_id, version, raw, imported_at) VALUES (?, ?, ?, NULL, ?, ?)").run(origin, requestId, id, raw, stamp);
    if (plan.book) keepCalibreBook(db, plan.book, stamp);
    const tags = [...new Set((args.tags ?? []).map((t) => t.trim()).filter(Boolean))];
    for (const tag of tags) db.prepare("INSERT OR IGNORE INTO quote_tags (quote_id, tag, concept_id, origin) VALUES (?, ?, ?, ?)").run(id, tag, conceptOf(db, tag), origin);
    const how = checkedHow(plan);
    const lead = origin === "capture" ? "capture" : "add_quote";
    db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'added', ?, ?, ?, ?)")
      .run(id, stamp, plan.exact ? null : args.text, plan.text, actor, `${lead}: ${how}`);
    db.prepare("INSERT INTO quotes_fts (rowid, text, comment, tags) VALUES (?, ?, ?, ?)").run(id, plan.text, comment ?? "", tags.join(" "));
    refreshSentences(db);
    return id;
  })();
}

/** Place flags the quote should carry, as a plan gives them: unpaginated in place of no_locator, and anchor_missing until posted. */
export const PLACE_FLAGS = ["no_locator", "unverified_page", "page_disagrees", "unpaginated"];
export function placeFlags(plan: Plan): string[] {
  const own = plan.flags ?? [];
  return [...(plan.locator || own.includes("unpaginated") ? [] : ["no_locator"]), ...own, ...(plan.anchor ? [ANCHOR_MISSING] : [])];
}

/** A chapter of an EPUB has no page: its section is the place, kept in the comment, before the caller's. */
export function commentOf(plan: Plan, comment: string | null | undefined): string | null {
  return [plan.section ? `Section: ${plan.section}` : null, comment?.trim() || null].filter(Boolean).join("\n\n") || null;
}

/** What add_quote keeps with an origin: the request, and where the words were found. */
export function originRaw(args: AddQuoteArgs, plan: Plan, requestId: string, source?: Record<string, unknown>): string {
  return JSON.stringify({ request: { ...args, request_id: requestId }, ...(source ? { source } : {}), ...(plan.book ? { book: plan.book } : {}),
    ...(plan.item ? { item: plan.item } : {}), ...(plan.reading ? { reading: plan.reading } : {}), ...(plan.position ? { position: plan.position } : {}), ...(plan.anchor ? { anchor: plan.anchor } : {}),
    ...(plan.restored ? { restored: { ...plan.restored, text: plan.text } } : {}) });
}

/** How a plan's words were checked, for the history. */
export function checkedHow(plan: Plan): string {
  return plan.status === "verified"
    ? plan.item ? `checked against the PDF of Zotero item ${plan.item.library}/${plan.item.key} (papers-mcp)${plan.exact ? "" : "; the wording is the paper's"}`
    : plan.reading ? `checked against reading ${plan.reading.key || readingKey(plan.reading.reading_uuid)} (readings-mcp)${plan.exact ? "" : "; the wording is the reading's"}`
    : `checked against Calibre book ${plan.book!.book_id}${plan.exact ? "" : "; the wording is the book's"}` : plan.note;
}

interface Extendable { id: number; work: number; text: string; comment: string | null; service: "corpus" | "papers" | "readings" }

/**
 * The quote add_quote's extends names, when an agent may lengthen it: a verified quote an agent saved, that no person
 * has edited or promoted (a person's quote, or one a person approved, changes only by their hand: propose_quote_fix).
 */
function extendable(db: DB, id: number, origin: string, reader = false): Extendable {
  if (origin !== ORIGIN || reader) throw new ToolError("Only an agent's add_quote lengthens a saved quote (extends). Nothing was saved.", { error: "bad-request" });
  if (!Number.isInteger(id) || id < 1) throw new ToolError("extends is a quote's number. Nothing was saved.", { error: "bad-request" });
  const q = extendRow(db, id);
  if (!q) throw new ToolError(`There's no quote ${id}. Nothing was saved.`, { error: "bad-request" });
  refuseUnlessExtendable(q, "Nothing was saved");
  const anchor = currentAnchor(db, id);
  return { id, work: q.work_id, text: q.text, comment: q.comment, service: anchorService(anchor) };
}

type ExtendRow = { id: number; kind: string; work_id: number; text: string; comment: string | null; status: string; edited: number; provenance: string | null; promoted: number };

const extendRow = (db: DB, id: number) => db.prepare(`SELECT q.id, q.kind, q.work_id, q.text, q.comment, q.status, q.edited, q.provenance,
  COALESCE(${PROMOTED}, 0) AS promoted FROM quotes q WHERE q.id = ?`).get(id) as ExtendRow | undefined;

/** Why an agent may not lengthen a quote, as words after its number; null when it may. */
function whyNotExtendable(q: ExtendRow): string | null {
  return q.kind !== "quote" ? "is a note" : q.status !== "verified" ? "wasn't checked against its book or paper"
    : readProvenance(q.provenance)?.generative !== true ? "wasn't saved by an agent" : q.edited ? "was edited by a person"
    : q.promoted ? "was promoted to the public site by a person" : null;
}

/** Throws not-extendable unless an agent may lengthen the quote; checked before corpus-mcp is asked, and again as it's saved. */
function refuseUnlessExtendable(q: ExtendRow, outcome: string): void {
  const why = whyNotExtendable(q);
  if (why) throw new ToolError(`Quote ${q.id} ${why}, so add_quote can't lengthen it. ${outcome}. Save the longer passage without extends, say in its comment which quote it extends, and tell the owner.`, { error: "not-extendable" });
}

/** Whether a quote's text has words or marks its source doesn't: brackets, emphasis, an ellipsis, or other words. Spacing and punctuation don't count. */
export function addsMarks(text: string, source: string): boolean {
  const marks = (t: string) => t.match(/[[\]*…]|\.\s?\.\s?\./g)?.length ?? 0;
  return lettersOf(text) !== lettersOf(source) || marks(text) > marks(source);
}

/** Whether `shorter` is a run of `longer`'s words: found whole, not starting or ending inside a word. Spacing doesn't count. */
export function containsRun(longer: string, shorter: string): boolean {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const [l, s] = [norm(longer), norm(shorter)];
  if (!s) return false;
  const word = /[\p{L}\p{N}]/u;
  for (let at = l.indexOf(s); at >= 0; at = l.indexOf(s, at + 1)) {
    if (!(at > 0 && word.test(l[at - 1]) && word.test(s[0])) && !(at + s.length < l.length && word.test(l[at + s.length]) && word.test(s[s.length - 1]))) return true;
  }
  return false;
}

/**
 * Lengthens a saved quote in place (add_quote's extends): its text, place, and anchor become the new passage's, which
 * holds its old words; its number, tags, comment (unless a new one is given), and history stay. A retry with the same
 * request_id returns it.
 */
async function extend(db: DB, e: Extendable, args: AddQuoteArgs, plan: Plan, requestId: string, actor: string, origin: string, source: CorpusClient | null): Promise<Record<string, unknown>> {
  const nothing = (why: string, error = "not-extendable") => { throw new ToolError(`${why} Nothing was saved; quote ${e.id} is unchanged.`, { error }); };
  if (plan.status !== "verified") nothing(`The new text couldn't be checked against the book or paper (${plan.note.replace(/\.$/, "")}), and a lengthened quote must be.`);
  if (plan.work !== e.work) nothing(`The new text was found in another work than quote ${e.id}'s.`);
  const what = { corpus: "a Calibre book", papers: "a paper", readings: "a reading" } as const;
  if (planService(plan) !== e.service) nothing(`The new text was checked against ${what[planService(plan)]} (${planService(plan)}-mcp), but quote ${e.id} is anchored in ${what[e.service]}.`);
  const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
  if (same(plan.text, e.text)) return { saved: false, reason: `Quote ${e.id} already has these words.`, ...sourceOf(db, e.id), quote: getQuote(db, e.id) };
  if (!containsRun(plan.text, e.text)) nothing(`Quote ${e.id}'s words aren't a run of the new text, so it isn't a lengthening of that quote. Save the passage on its own instead.`);
  const other = sameWords(db, plan.work, plan.text, e.id);
  if (other !== undefined) return { saved: false, reason: `Quote ${other} already has the longer text; cite it instead of quote ${e.id}.`, ...sourceOf(db, other), quote: getQuote(db, other) };

  const stamp = now();
  db.transaction(() => {
    // A person may have edited or promoted it while corpus-mcp was checking the words.
    const now_ = extendRow(db, e.id);
    if (!now_) nothing(`Quote ${e.id} was deleted while the new text was being checked.`);
    refuseUnlessExtendable(now_!, `Nothing was saved; quote ${e.id} is unchanged`);
    const q = db.prepare("SELECT text, comment, flags FROM quotes WHERE id = ?").get(e.id) as { text: string; comment: string | null; flags: string };
    if (q.text !== e.text) nothing(`Quote ${e.id} changed while the new text was being checked.`);
    const kept = (JSON.parse(q.flags) as string[]).filter((f) => !PLACE_FLAGS.includes(f) && f !== ANCHOR_MISSING && f !== ANCHOR_LOST);
    const flags = [...kept, ...placeFlags(plan)];
    // The comment the agent gave before, without the section line the old place put in front of it.
    const own = args.comment !== undefined ? args.comment : (q.comment ?? "").replace(/^Section: [^\n]*(\n\n)?/, "");
    const comment = commentOf(plan, own);
    db.prepare(`UPDATE quotes SET text = ?, text_key = ?, locator_kind = ?, locator = ?, comment = ?, flags = ?, grade = CASE WHEN status = 'unparsed' THEN grade ELSE ? END,
      sentence = NULL, updated_at = ?, updated_by = ? WHERE id = ?`)
      .run(plan.text, quoteKey(plan.text), plan.locator ? plan.locatorKind : "none", plan.locator, comment, JSON.stringify(flags), gradeOfFlags(flags), stamp, actor, e.id);
    db.prepare("INSERT INTO quote_origins (kind, ref, quote_id, version, raw, imported_at) VALUES (?, ?, ?, NULL, ?, ?)").run(origin, requestId, e.id, originRaw(args, plan, requestId), stamp);
    if (plan.book) keepCalibreBook(db, plan.book, stamp);
    for (const tag of new Set((args.tags ?? []).map((t) => t.trim()).filter(Boolean))) {
      db.prepare("INSERT OR IGNORE INTO quote_tags (quote_id, tag, concept_id, origin) VALUES (?, ?, ?, ?)").run(e.id, tag, conceptOf(db, tag), origin);
    }
    db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'extended', ?, ?, ?, ?)")
      .run(e.id, stamp, e.text, plan.text, actor, `add_quote extends: the longer passage it belongs to, ${checkedHow(plan)}`);
    db.prepare("UPDATE quotes_fts SET text = ?, comment = ?, tags = (SELECT group_concat(tag, ' ') FROM quote_tags WHERE quote_id = ?) WHERE rowid = ?").run(plan.text, comment ?? "", e.id, e.id);
    refreshSentences(db);
  })();
  const warnings: string[] = [];
  let anchored = false;
  if (plan.anchor && source) {
    anchored = await postAnchor(db, source, e.id, plan.anchor, hintOf(args));
    if (!anchored) warnings.push(`${source.name ?? "corpus-mcp"} didn't store the new anchor; the quote is flagged anchor_missing and the next import posts it again.`);
  }
  if (!plan.exact) warnings.push(`The text is ${wordingOf(plan)} wording, which differs from what was sent (quote marks, spacing, or case).`);
  warnings.push(...(plan.warnings ?? []));
  return { saved: true, extended: e.id, status: plan.status, anchored, warnings, book: plan.book, ...(plan.item ? { item: plan.item } : {}), ...(plan.reading ? { reading: plan.reading } : {}), ...(plan.position ? { position: plan.position } : {}), quote: getQuote(db, e.id) };
}

function takeOver(db: DB, id: number, args: AddQuoteArgs, plan: Plan, requestId: string, actor: string, origin: string, raw: string, stamp: string): { takenOver: number } {
  db.prepare("INSERT INTO quote_origins (kind, ref, quote_id, version, raw, imported_at) VALUES (?, ?, ?, NULL, ?, ?)").run(origin, requestId, id, raw, stamp);
  const tags = [...new Set((args.tags ?? []).map((t) => t.trim()).filter(Boolean))];
  for (const tag of tags) db.prepare("INSERT OR IGNORE INTO quote_tags (quote_id, tag, concept_id, origin) VALUES (?, ?, ?, ?)").run(id, tag, conceptOf(db, tag), origin);
  if (plan.anchor) {
    db.prepare(`UPDATE quotes SET flags = json_insert(flags, '$[#]', ?), updated_at = ?, updated_by = ? WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(flags) WHERE value = ?)`).run(ANCHOR_MISSING, stamp, actor, id, ANCHOR_MISSING);
  }
  db.prepare("UPDATE quotes_fts SET tags = (SELECT group_concat(tag, ' ') FROM quote_tags WHERE quote_id = ?) WHERE rowid = ?").run(id, id);
  db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'taken_over', NULL, NULL, ?, ?)")
    .run(id, stamp, actor, `take-corpus-quotes: corpus-mcp's quote ${requestId} has these words${plan.book ? `, checked against Calibre book ${plan.book.book_id}` : ""}`);
  refreshSentences(db);
  return { takenOver: id };
}

/**
 * Posts a quote's anchor, trying a failed connection again and verifying again once if corpus-mcp says the
 * anchor is stale; clears anchor_missing when stored.
 */
export async function postAnchor(db: DB, corpus: CorpusClient, id: number, anchor: Record<string, unknown>, hint?: number): Promise<boolean> {
  let current = anchor;
  let reverified = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await corpus.anchor(id, current);
      const flags = (JSON.parse(db.prepare("SELECT flags FROM quotes WHERE id = ?").pluck().get(id) as string) as string[]).filter((f) => f !== ANCHOR_MISSING);
      db.prepare("UPDATE quotes SET flags = ? WHERE id = ?").run(JSON.stringify(flags), id);
      // A stale anchor was verified again: keep the one corpus-mcp took, so the sentence check (and a later relabel) reads it.
      if (current !== anchor) {
        const origin = db.prepare(`SELECT rowid, raw FROM quote_origins WHERE quote_id = ? AND kind IN ('agent', 'corpus')
          AND json_extract(raw, '$.anchor') IS NOT NULL ORDER BY imported_at DESC, rowid DESC LIMIT 1`).get(id) as { rowid: number; raw: string } | undefined;
        if (origin) db.prepare("UPDATE quote_origins SET raw = ? WHERE rowid = ?").run(JSON.stringify({ ...JSON.parse(origin.raw), anchor: current }), origin.rowid);
        refreshSentences(db);
      }
      return true;
    } catch (error) {
      if (!(error instanceof CorpusError)) throw error;
      if (error.code === "stale-anchor") {
        if (reverified) return false;
        reverified = true;
        const text = db.prepare("SELECT text FROM quotes WHERE id = ?").pluck().get(id) as string;
        try {
          const v = await corpus.verify({ book: anchorBook(current), text, ...(hint ? { file_page: hint } : {}) });
          if (!v.match) return false;
          current = v.anchor;
        } catch {
          return false;
        }
      } else if (error.status !== 0 && error.status < 500) {
        return false;
      }
    }
  }
  return false;
}

/** The key a service takes back for an anchor's source: a reading's UUID, a paper's Zotero item, or a book's Calibre UUID. */
export function anchorBook(anchor: Record<string, unknown>): string {
  if (typeof anchor.reading_uuid === "string") return readingKey(anchor.reading_uuid);
  const z = anchor.zotero as { library?: string; key?: string } | undefined;
  return z?.library && z.key ? `zotero:${z.library}/${z.key}` : String(anchor.calibre_uuid);
}

/** Posts the anchors of quotes flagged anchor_missing again, those this client keeps (a reading's, a paper's, or a book's). Run after each import. */
export async function retryAnchors(db: DB, corpus: CorpusClient): Promise<{ tried: number; stored: number }> {
  // Each quote's newest anchor only: a lengthened quote (add_quote's extends) keeps its old origin, whose anchor is stale.
  const rows = (db.prepare(`SELECT q.id, o.raw FROM quotes q JOIN quote_origins o ON o.rowid = (SELECT o2.rowid FROM quote_origins o2 WHERE o2.quote_id = q.id
      AND o2.kind IN ('agent', 'corpus') AND json_extract(o2.raw, '$.anchor') IS NOT NULL ORDER BY o2.imported_at DESC, o2.rowid DESC LIMIT 1)
    WHERE EXISTS (SELECT 1 FROM json_each(q.flags) WHERE value = ?)`).all(ANCHOR_MISSING) as { id: number; raw: string }[])
    .filter((r) => keepsAnchor(corpus, (JSON.parse(r.raw) as { anchor?: unknown }).anchor));
  let stored = 0;
  for (const r of rows) {
    const raw = JSON.parse(r.raw) as { anchor?: Record<string, unknown>; request?: AddQuoteArgs };
    if (raw.anchor && (await postAnchor(db, corpus, r.id, raw.anchor, hintOf(raw.request)))) stored++;
  }
  return { tried: rows.length, stored };
}

// --- corpus-mcp's own quotes ---------------------------------------------------------------------

/** One of corpus-mcp's saved quotes, as GET /api/quotes lists them. */
export interface CorpusQuote {
  id: number; book_id: string; calibre_uuid: string; title: string; text: string; note: string | null; labels: string[];
  page: number | null; status: string; created_by: string | null; created_at: string; [field: string]: unknown;
}

/**
 * Takes over corpus-mcp's quotes (docs/dev-briefs/holdings-and-quotes.md §2.3): each is checked against its
 * book again, as add_quote does, saved with origin "corpus" (its corpus-mcp id as the ref, so a re-run skips
 * it) and its labels as tags exactly as written, and its new anchor posted. A book not in Zotero arrives as an
 * unmatched work carrying the Calibre UUID. Returns each quote's old and new id, or why it wasn't taken.
 */
export async function importCorpusQuotes(db: DB, corpus: CorpusClient, quotes: CorpusQuote[], o: { primary?: string | null; skip?: number[]; dryRun?: boolean } = {}) {
  const results: { corpus_id: number; quote_id?: number; status?: string; anchored?: boolean; taken_over?: boolean; skipped?: string; error?: string }[] = [];
  for (const c of quotes) {
    if (o.skip?.includes(c.id)) { results.push({ corpus_id: c.id, skipped: "asked to skip" }); continue; }
    const taken = db.prepare("SELECT quote_id FROM quote_origins WHERE kind = 'corpus' AND ref = ?").pluck().get(String(c.id)) as number | undefined;
    if (taken !== undefined) { results.push({ corpus_id: c.id, quote_id: taken, skipped: "already taken" }); continue; }
    if (o.dryRun) { results.push({ corpus_id: c.id, skipped: `dry run: would check it against ${c.calibre_uuid} (${c.title})` }); continue; }
    try {
      const r = await addQuote(db, {
        work: c.calibre_uuid, text: c.text, ...(c.page ? { file_page: c.page } : {}), ...(c.note?.trim() ? { comment: c.note } : {}),
        tags: c.labels, request_id: String(c.id),
      }, { corpus, primary: o.primary, origin: "corpus", actor: `corpus-mcp${c.created_by ? `:${c.created_by}` : ""}`, source: c });
      const q = r.quote as { id: number; status: string };
      results.push({ corpus_id: c.id, quote_id: q.id, status: q.status, anchored: r.anchored as boolean | undefined,
        ...(r.taken_over ? { taken_over: true } : r.saved ? {} : { skipped: r.reason as string }) });
    } catch (error) {
      results.push({ corpus_id: c.id, error: (error as Error).message });
    }
  }
  return results;
}

// --- Following the anchors -----------------------------------------------------------------------

export interface AnchorChange {
  seq: number; quote_id: number; kind: "stored" | "replaced" | "reanchored" | "orphaned" | "found" | "deleted";
  status: string | null; anchor: Record<string, unknown> | null; at: string;
}
export interface AnchorChanges { log: string; changes: AnchorChange[]; last: number }

/**
 * Follows corpus-mcp's anchor changes (docs/dev-briefs/holdings-and-quotes.md §2.4), from the change number
 * kept in meta with the log id it belongs to; a new log id (corpus-mcp's change log was started again) means
 * reading from the start, which is safe, since applying a change twice changes nothing. An orphaned anchor
 * (the book's new file no longer has the words) keeps the quote verified, since it was checked, and flags it
 * anchor_lost for a person; found again, or stored again, clears the flag. Each anchor corpus-mcp now has
 * replaces the one kept with the quote's origin, except an orphaned one's; one on another printed page moves the quote's
 * page too (relabel). A deleted anchor changes nothing here. Changes for quotes
 * this store doesn't have are passed over.
 */
export async function followAnchors(db: DB, corpus: CorpusClient): Promise<{ read: number; lost: number; found: number; updated: number; relabelled: number; from: number; to: number }> {
  // Each service numbers its own changes: corpus-mcp's are kept under corpus_anchor_*, papers-mcp's under papers_anchor_*, readings-mcp's under readings_anchor_*.
  const [logKey, seqKey] = [`${corpus.kind ?? "corpus"}_anchor_log`, `${corpus.kind ?? "corpus"}_anchor_seq`];
  const name = corpus.name ?? "corpus-mcp", noun = corpus.kind === "papers" ? "paper's PDF" : corpus.kind === "readings" ? "reading's file" : "book's file";
  let log = getMeta(db, logKey);
  let since = Number(getMeta(db, seqKey) ?? 0);
  const counts = { read: 0, lost: 0, found: 0, updated: 0, relabelled: 0, from: since, to: since };
  const flagged = (id: number, flag: string) =>
    db.prepare("SELECT 1 FROM quotes q WHERE id = ? AND EXISTS (SELECT 1 FROM json_each(q.flags) WHERE value = ?)").pluck().get(id, flag) !== undefined;
  const setFlag = (id: number, flag: string, on: boolean, stamp: string) => {
    if (flagged(id, flag) === on) return false;
    db.prepare(`UPDATE quotes SET flags = ${on ? "json_insert(flags, '$[#]', ?)" : "(SELECT json_group_array(value) FROM json_each(flags) WHERE value != ?)"},
      updated_at = ?, updated_by = ? WHERE id = ?`).run(flag, stamp, name, id);
    return true;
  };
  for (;;) {
    let page = await corpus.anchorChanges(since);
    if (page.log !== log) {
      if (since !== 0) page = await corpus.anchorChanges((since = 0));
      log = page.log;
      counts.from = 0;
    }
    if (!page.changes.length) break;
    // A page that doesn't move past `since` would be read again forever.
    if (page.changes.at(-1)!.seq <= since) throw new Error(`${name}'s anchor changes after ${since} ended at ${page.changes.at(-1)!.seq}; stopped following them.`);
    db.transaction(() => {
      for (const c of page.changes) {
        counts.read++;
        const origin = db.prepare(`SELECT o.rowid, o.raw FROM quote_origins o JOIN quotes q ON q.id = o.quote_id WHERE o.quote_id = ? AND o.kind IN ('agent', 'corpus')
          AND json_extract(o.raw, '$.anchor') IS NOT NULL ORDER BY o.imported_at DESC, o.rowid DESC LIMIT 1`).get(c.quote_id) as { rowid: number; raw: string } | undefined;
        if (!origin || c.kind === "deleted") continue;
        // A quote whose anchor another service keeps (a book's, a paper's, or a reading's) isn't this feed's to change.
        if (!keepsAnchor(corpus, (JSON.parse(origin.raw) as { anchor?: unknown }).anchor)) continue;
        const stamp = now();
        // An orphaned change carries the last anchor (corpus-mcp and papers-mcp send the sha256 of the file it was last found in); the one kept stays the last good one.
        if (c.anchor && c.kind !== "orphaned") {
          const raw = JSON.parse(origin.raw) as Record<string, unknown>;
          if (JSON.stringify(raw.anchor) !== JSON.stringify(c.anchor)) {
            db.prepare("UPDATE quote_origins SET raw = ? WHERE rowid = ?").run(JSON.stringify({ ...raw, anchor: c.anchor }), origin.rowid);
            counts.updated++;
            if (relabel(db, c, raw.anchor as AnchorLabels | undefined, stamp, name)) counts.relabelled++;
          }
        }
        if (c.kind === "orphaned") {
          if (setFlag(c.quote_id, ANCHOR_LOST, true, stamp)) {
            counts.lost++;
            db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'anchor_lost', NULL, NULL, ?, ?)")
              .run(c.quote_id, stamp, name, `${name} change ${c.seq}: the ${noun} changed and no longer has these words`);
          }
        } else if (setFlag(c.quote_id, ANCHOR_LOST, false, stamp)) {
          counts.found++;
          db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'anchor_found', NULL, NULL, ?, ?)")
            .run(c.quote_id, stamp, name, `${name} change ${c.seq}: ${c.kind === "found" ? `found in the ${corpus.kind === "papers" ? "paper" : corpus.kind === "readings" ? "reading" : "book"} again` : "anchored again"}`);
        }
      }
      since = page.changes.at(-1)!.seq;
      setMeta(db, logKey, log!);
      setMeta(db, seqKey, String(since));
    })();
  }
  // Kept even when no change was read, so a new, empty log's 0 replaces the old log's change number.
  if (log !== undefined) {
    setMeta(db, logKey, log);
    setMeta(db, seqKey, String(since));
  }
  refreshSentences(db);
  counts.to = since;
  return counts;
}

// --- Calibre books -------------------------------------------------------------------------------

/**
 * Keeps corpus-mcp's record of a Calibre book a work here came from, for cite_quote (queries.ts calibreBookOf),
 * under the UUID as the work's origin spells it; the table ignores case either way.
 */
export function keepCalibreBook(db: DB, book: Book, stamp = now(), uuid = book.calibre_uuid): void {
  if (!uuid) return;
  db.prepare(`INSERT INTO calibre_books (calibre_uuid, book_id, data, fetched_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (calibre_uuid) DO UPDATE SET book_id = excluded.book_id, data = excluded.data, fetched_at = excluded.fetched_at`)
    .run(uuid, book.book_id ?? null, JSON.stringify(book), stamp);
}

/**
 * Brings corpus-mcp's record of each Calibre book a work here came from up to date, from its books feed: a
 * citekey pinned since, or a Zotero item matched, is what cite_quote cites the work by until the work is filed. The
 * work's title, authors, and year follow the book's too (followCalibreDetails).
 * Run after each import; the feed's ETag is kept, so an unchanged feed is one short request.
 */
export async function refreshCalibreBooks(db: DB, corpus: CorpusClient): Promise<{ books: number; updated: number; unchanged: boolean; folded: CalibreFold[]; corrected: WorkCorrection[] }> {
  const uuids = db.prepare("SELECT DISTINCT ref FROM work_origins WHERE kind = 'calibre'").pluck().all() as string[];
  // Followed whether or not the feed changed: the Zotero item may reach the mirror a sync after corpus-mcp matched it.
  const follow = () => ({ folded: followCalibreMatches(db), corrected: followCalibreDetails(db) });
  if (!uuids.length || !corpus.booksFeed) return { books: uuids.length, updated: 0, unchanged: true, ...follow() };
  const etag = getMeta(db, "corpus_books_etag");
  const feed = await corpus.booksFeed(etag);
  if (!feed) return { books: uuids.length, updated: 0, unchanged: true, ...follow() };
  const wanted = new Map(uuids.map((u) => [u.toLowerCase(), u]));
  let updated = 0;
  const stamp = now();
  db.transaction(() => {
    for (const book of feed.books) {
      const uuid = book.calibre_uuid ? wanted.get(book.calibre_uuid.toLowerCase()) : undefined;
      if (!uuid) continue;
      const before = db.prepare("SELECT data FROM calibre_books WHERE calibre_uuid = ?").pluck().get(uuid) as string | undefined;
      if (before === JSON.stringify(book)) continue;
      keepCalibreBook(db, book, stamp, uuid);
      updated++;
    }
    if (feed.etag) setMeta(db, "corpus_books_etag", feed.etag);
  })();
  return { books: uuids.length, updated, unchanged: false, ...follow() };
}

/**
 * Brings each work made for a Calibre book not in Zotero up to date with corpus-mcp's record of the book: an author
 * or title corrected in Calibre since. A work from the old site keeps its record there, and nothing is blanked by a
 * book with no title or authors.
 */
function followCalibreDetails(db: DB): WorkCorrection[] {
  const rows = db.prepare(`SELECT w.id, c.data FROM works w JOIN work_origins o ON o.work_id = w.id AND o.kind = 'calibre' JOIN calibre_books c ON c.calibre_uuid = o.ref
    WHERE w.match != 'zotero' AND NOT EXISTS (SELECT 1 FROM work_origins d WHERE d.work_id = w.id AND d.kind = 'drupal')
    ORDER BY w.id, o.rowid`).all() as { id: number; data: string }[];
  const stamp = now();
  // A work with two Calibre books (duplicates folded together) goes by the first.
  const first = new Map<number, Book>();
  for (const r of rows) if (!first.has(r.id)) first.set(r.id, JSON.parse(r.data) as Book);
  return db.transaction(() => [...first].flatMap(([id, book]) => correctWork(db, id, {
    ...(book.title ? { title: book.title } : {}), ...(book.authors?.length ? { authors: JSON.stringify(book.authors) } : {}),
    ...(book.year === undefined ? {} : { year: book.year === null ? null : String(book.year) }),
  }, stamp) ?? []))();
}

// --- Chapter locators ----------------------------------------------------------------------------

export interface ChapterFill { id: number; section: string; from: string | null; locator: string; comment_section: boolean }

/**
 * Quotes checked against an EPUB before add_quote kept the chapter as the locator: no locator, and a section in
 * the place corpus-mcp named. Each gets "chap. <n>" (or the section's title), loses no_locator, and a history
 * entry; the "Section: …" line in its comment stays. A chapter locator add_quote or this set is worked out again,
 * and corrected when it differs (a better reading of the section); a page, or a locator a person edited, is left
 * alone. Dry run unless apply.
 */
export function fillChapterLocators(db: DB, o: { apply?: boolean; ids?: number[]; actor?: string } = {}): ChapterFill[] {
  const rows = db.prepare(`SELECT q.id, q.comment, q.locator, o.raw FROM quotes q JOIN quote_origins o ON o.quote_id = q.id
    WHERE o.kind IN ('agent', 'corpus') AND q.kind = 'quote'
      AND ((q.locator IS NULL AND q.locator_kind = 'none') OR (q.locator_kind = 'chapter' AND q.edited = 0))
      AND COALESCE(json_extract(o.raw, '$.anchor.section'), json_extract(o.raw, '$.position.section')) IS NOT NULL
      AND COALESCE(json_extract(o.raw, '$.position.page_label'), json_extract(o.raw, '$.anchor.page_label')) IS NULL
    ORDER BY q.id, o.imported_at`).all() as { id: number; comment: string | null; locator: string | null; raw: string }[];
  const fills: ChapterFill[] = [];
  const seen = new Set<number>();
  for (const r of rows) {
    if (seen.has(r.id) || (o.ids && !o.ids.includes(r.id))) continue;
    seen.add(r.id);
    const raw = JSON.parse(r.raw) as { position?: { section?: string | null }; anchor?: { section?: string | null } };
    // The newest anchor's section first: corpus-mcp corrects a section by re-anchoring, and followAnchors keeps that.
    const section = currentAnchor(db, r.id)?.section ?? raw.position?.section ?? raw.anchor?.section ?? null;
    const locator = chapterLocator(section);
    if (!section || !locator || locator === r.locator) continue;
    fills.push({ id: r.id, section, from: r.locator === null ? null : `chap. ${r.locator}`, locator: `chap. ${locator}`, comment_section: (r.comment ?? "").includes(`Section: ${section}`) });
  }
  if (!o.apply) return fills;
  const actor = o.actor ?? "migrate";
  db.transaction(() => {
    const stamp = now();
    for (const f of fills) {
      const value = f.locator.slice("chap. ".length);
      const changed = db.prepare(`UPDATE quotes SET locator_kind = 'chapter', locator = ?,
        flags = (SELECT json_group_array(value) FROM json_each(flags) WHERE value != 'no_locator'), updated_at = ?, updated_by = ?
        WHERE id = ? AND ${f.from === null ? "locator IS NULL" : "locator_kind = 'chapter' AND edited = 0 AND locator = ?"}`)
        .run(value, stamp, actor, f.id, ...(f.from === null ? [] : [f.from.slice("chap. ".length)])).changes;
      if (!changed) continue;
      db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'locator', ?, ?, ?, ?)")
        .run(f.id, stamp, JSON.stringify({ locator: f.from }), JSON.stringify({ locator: f.locator }), actor, `The EPUB's chapter, from the section corpus-mcp named: ${f.section}`);
    }
  })();
  return fills;
}

interface AnchorLabels { page_label?: string | null; end_page_label?: string | null; label_source?: string | null; section?: string | null; paragraph?: number | null; end_paragraph?: number | null }

/**
 * The locator add_quote would give a passage at this anchor, when no page was given: its printed page when the
 * source prints one (an anchor from before label_source counts its page_label as printed, as quote-mcp did then),
 * else its chapter or section, else none.
 */
export function anchorLocator(a: AnchorLabels | undefined): { kind: LocatorKind; value: string | null } {
  if (!a) return { kind: "none", value: null };
  const printed = a.label_source == null || (PRINTED_SOURCES as readonly string[]).includes(a.label_source);
  if (a.page_label && printed) return { kind: "page", value: pageSpan(a.page_label, a.end_page_label) };
  return structuralPlace(a.section, a.paragraph, a.end_paragraph);
}

/** The flags an anchor's place sets on a quote that follows it (no_locator, unverified_page, unpaginated). */
function anchorFlags(a: AnchorLabels, l: { value: string | null }): string[] {
  if (a.label_source === "unpaginated" && !l.value) return ["unpaginated"];
  return [...(l.value ? [] : ["no_locator"]), ...(a.label_source === "file" ? ["unverified_page"] : [])];
}

const shown = (l: { kind: string; value: string | null }) => locatorText(l.kind, l.value);

/**
 * A new anchor that places the passage differently (corpus-mcp's or papers-mcp's pages were pinned, relabelled,
 * marked unpaginated, or found to be file positions; its outline changed): the quote's locator follows, in either
 * direction (page → chapter/section/none, and back), with a history entry, when it is still what the old anchor
 * gave. A quote whose page a caller supplied (unverified_page, page_disagrees) is reconciled instead: a pinned or
 * PDF page that agrees clears the flag; one that disagrees leaves the page and the flag for a person; a source
 * marked unpaginated turns unverified_page into page_disagrees. A locator set to anything else (a person's
 * correction), one a person set even to the anchor's place, or one with a pending locator proposal, is left alone; `quote-mcp locators` lists those.
 * docs/dev-briefs/unpaginated-locators.md §6.5.
 */
function relabel(db: DB, c: AnchorChange, before: AnchorLabels | undefined, stamp: string, name = "corpus-mcp"): boolean {
  const after = c.anchor as AnchorLabels;
  const q = db.prepare("SELECT locator_kind, locator, flags FROM quotes WHERE id = ?").get(c.quote_id) as { locator_kind: LocatorKind; locator: string | null; flags: string } | undefined;
  if (!q) return false;
  // A person is deciding its place (a pending proposal for its locator): the proposal would go stale.
  if (db.prepare("SELECT 1 FROM proposals WHERE quote_id = ? AND status = 'pending' AND json_extract(change, '$.locator') IS NOT NULL").get(c.quote_id)) return false;
  // A person chose its place (an edit or an accepted proposal that set the locator): never overwritten, even when it
  // matches what the old anchor gave. Other edits (a comment, the text) leave the place following its anchor.
  if (db.prepare("SELECT 1 FROM history WHERE quote_id = ? AND kind = 'edited' AND json_type(after, '$.locator') IS NOT NULL").get(c.quote_id)) return false;
  const flags = JSON.parse(q.flags) as string[];
  const current = { kind: q.locator_kind, value: q.locator };
  const same = (a: { kind: string; value: string | null }, b: { kind: string; value: string | null }) =>
    (a.value === null && b.value === null) || (a.kind === b.kind && (a.value ?? "").replace(/-/g, "–") === (b.value ?? "").replace(/-/g, "–"));
  const write = (to: { kind: LocatorKind; value: string | null }, newFlags: string[], reason: string) => {
    db.prepare("UPDATE quotes SET locator_kind = ?, locator = ?, flags = ?, grade = CASE WHEN status = 'unparsed' THEN grade ELSE ? END, updated_at = ?, updated_by = ? WHERE id = ?")
      .run(to.value ? to.kind : "none", to.value, JSON.stringify(newFlags), gradeOfFlags(newFlags), stamp, name, c.quote_id);
    db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'locator', ?, ?, ?, ?)")
      .run(c.quote_id, stamp, JSON.stringify({ locator: shown(current) }), JSON.stringify({ locator: shown(to) }), name, `${name} change ${c.seq}: ${reason}`);
    return true;
  };
  const setFlags = (newFlags: string[], reason: string) => {
    if (JSON.stringify(newFlags) === JSON.stringify(flags)) return false;
    db.prepare("UPDATE quotes SET flags = ?, grade = CASE WHEN status = 'unparsed' THEN grade ELSE ? END, updated_at = ?, updated_by = ? WHERE id = ?")
      .run(JSON.stringify(newFlags), gradeOfFlags(newFlags), stamp, name, c.quote_id);
    db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'flags', ?, ?, ?, ?)")
      .run(c.quote_id, stamp, JSON.stringify({ flags }), JSON.stringify({ flags: newFlags }), name, `${name} change ${c.seq}: ${reason}`);
    return true;
  };
  const from = anchorLocator(before), to = anchorLocator(after);
  const noun = name === "papers-mcp" ? "paper's" : name === "readings-mcp" ? "reading's" : "book's";

  // A page the caller supplied: the old anchor didn't give it, so it is reconciled, never moved.
  const supplied = current.kind === "page" && (flags.includes("unverified_page") || flags.includes("page_disagrees")) && !same(current, from);
  if (supplied) {
    if (after.label_source && AUTHORITATIVE.includes(after.label_source) && after.page_label) {
      if (!sameLabel(current.value!, after.page_label, after.end_page_label ?? null)) return false;
      return setFlags(flags.filter((f) => f !== "unverified_page" && f !== "page_disagrees"), `the ${noun} pinned numbering agrees with the page given, p. ${current.value}`);
    }
    if (after.label_source === "unpaginated" && flags.includes("unverified_page")) {
      return setFlags([...flags.filter((f) => f !== "unverified_page" && f !== "page_disagrees"), "page_disagrees"],
        `the ${noun} file was marked as having no printed pages, but p. ${current.value} was given: a person should decide`);
    }
    return false;
  }
  // Still what the old anchor gave (or, for a chapter saved before section locators, what it gave then).
  const follows = same(current, from) || (current.kind === "chapter" && current.value === chapterLocator(before?.section));
  if (!follows) return false;
  const kept = flags.filter((f) => !PLACE_FLAGS.includes(f));
  if (same(from, to)) {
    // The same place, on a source whose pages are now known for what they are (file positions found to be an
    // unpaginated converter's, say): only the flags the place sets change.
    const newFlags = [...kept, ...anchorFlags(after, to)];
    if ([...newFlags].sort().join() === [...flags].sort().join()) return false;
    const why = after.label_source === "unpaginated" ? `the ${noun} file has no printed pages, so ${shown(to) ?? "the work alone"} is the place to cite`
      : `the ${noun} page labels are now ${after.label_source ?? "known"}`;
    return setFlags(newFlags, why);
  }
  const reason = to.kind === "page" ? `the ${noun} pages were relabelled, and the passage is on printed page ${to.value}`
    : after.label_source === "unpaginated" ? `the ${noun} file has no printed pages, so the passage is located by ${shown(to) ?? "the work alone"}`
    : after.label_source === "file" ? `the ${noun} page numbers are file positions, not printed pages, so the passage is located by ${shown(to) ?? "the work alone"}`
    : `the passage's place in the ${noun} outline is now ${shown(to) ?? "unknown"}`;
  return write(to, [...kept, ...anchorFlags(after, to)], reason);
}

export interface PageFix { id: number; from: string; to: string; edited: boolean; source: "corpus" | "anchor" }

export const pageSpan = (label: string, end?: string | null) => (end && end !== label ? `${label}–${end}` : label);

/**
 * Verified quotes whose page isn't the book's printed page now: saved before corpus-mcp labelled the book's
 * pages, or relabelled since without a new anchor (a re-index changes labels without re-anchoring; a reanchored change
 * that relabels moves the page itself, in followAnchors), or edited by a person. With corpus-mcp, each passage is looked up again (its anchor's text, from its page)
 * for the label it has now; without, or when it isn't found, the newest anchor's label is used. Each gets the
 * printed page ("392", "392–393"), with a history entry; a locator a person edited is listed and left alone.
 * Dry run unless apply.
 */
export async function fillPageLocators(db: DB, corpus: CorpusClient | null, o: { apply?: boolean; ids?: number[]; actor?: string } = {}): Promise<PageFix[]> {
  const rows = db.prepare(`SELECT q.id, q.locator, q.edited, o.raw FROM quotes q JOIN quote_origins o ON o.quote_id = q.id
    WHERE o.kind IN ('agent', 'corpus') AND q.status = 'verified' AND q.locator_kind = 'page' AND q.locator IS NOT NULL
      AND json_extract(o.raw, '$.anchor') IS NOT NULL
    ORDER BY q.id, o.imported_at DESC, o.rowid DESC`).all() as { id: number; locator: string; edited: number; raw: string }[];
  const fixes: PageFix[] = [];
  const seen = new Set<number>();
  for (const r of rows) {
    // The newest origin with an anchor is the one followAnchors keeps up to date.
    if (seen.has(r.id) || (o.ids && !o.ids.includes(r.id))) continue;
    seen.add(r.id);
    const a = (JSON.parse(r.raw) as { anchor: { calibre_uuid?: string; text?: string; start_page?: number; page_label?: string | null; end_page_label?: string | null } }).anchor;
    let to = a.page_label ? pageSpan(a.page_label, a.end_page_label) : null;
    let source: PageFix["source"] = "anchor";
    if (corpus && a.calibre_uuid && a.text) {
      try {
        const v = await corpus.verify({ book: a.calibre_uuid, text: a.text, ...(typeof a.start_page === "number" ? { file_page: a.start_page + 1 } : {}) });
        const now_ = v.match ? (v.anchor as { page_label?: string | null; end_page_label?: string | null }) : null;
        if (now_?.page_label) [to, source] = [pageSpan(now_.page_label, now_.end_page_label), "corpus"];
      } catch (error) {
        if (!(error instanceof CorpusError)) throw error;
      }
    }
    if (!to || r.locator.replace(/-/g, "–") === to) continue;
    fixes.push({ id: r.id, from: r.locator, to, edited: Boolean(r.edited), source });
  }
  if (!o.apply) return fixes;
  const actor = o.actor ?? "migrate";
  db.transaction(() => {
    const stamp = now();
    for (const f of fixes) {
      if (f.edited) continue;
      const changed = db.prepare("UPDATE quotes SET locator = ?, updated_at = ?, updated_by = ? WHERE id = ? AND locator = ? AND edited = 0")
        .run(f.to, stamp, actor, f.id, f.from).changes;
      if (!changed) continue;
      db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'locator', ?, ?, ?, ?)")
        .run(f.id, stamp, JSON.stringify({ locator: `p. ${f.from}` }), JSON.stringify({ locator: `p. ${f.to}` }), actor,
          f.source === "corpus" ? "The printed page corpus-mcp finds the passage on now, not the file's page" : "The printed page corpus-mcp's anchor has, not the file's page");
    }
  })();
  return fixes;
}

export interface PlaceFix {
  id: number; from: string | null; to: string | null; flags: string[]; reason: string;
  /** Why it was listed and not changed: a person edited it, or a proposal for its locator is pending. */
  left?: "edited" | "proposal";
}

/**
 * Verified quotes whose locator came from an anchor saved before corpus-mcp and papers-mcp said where their page
 * labels come from (label_source; docs/dev-briefs/unpaginated-locators.md §6.5 backfill). Their first refresh after
 * that sent the anchors again without printed pages for file positions, and the old page wasn't followed then:
 *   - a page that is the passage's file position, on a source whose labels are file positions or that has no
 *     printed pages, becomes its chapter or section (flagged unverified_page, or unpaginated when there is none);
 *   - another page on such a source (one someone supplied) is kept and flagged unverified_page (file) or
 *     page_disagrees (unpaginated), for a person;
 *   - a chapter, section, or no locator on a source that now prints a page for the passage takes that page;
 *   - no locator on a source with no printed pages is flagged unpaginated, not no_locator.
 * A quote a person edited, or one with a pending proposal (a person is deciding its place), is listed and left
 * alone. Dry run unless apply.
 */
export function fillPlaceLocators(db: DB, o: { apply?: boolean; ids?: number[]; actor?: string } = {}): PlaceFix[] {
  const rows = db.prepare(`SELECT q.id, q.locator_kind, q.locator, q.flags, q.edited, o.raw,
      EXISTS (SELECT 1 FROM proposals p WHERE p.quote_id = q.id AND p.status = 'pending' AND json_extract(p.change, '$.locator') IS NOT NULL) AS proposal
    FROM quotes q JOIN quote_origins o ON o.quote_id = q.id
    WHERE o.kind IN ('agent', 'corpus') AND q.status = 'verified' AND q.kind = 'quote' AND json_extract(o.raw, '$.anchor') IS NOT NULL
    ORDER BY q.id, o.imported_at DESC, o.rowid DESC`).all() as
    { id: number; locator_kind: LocatorKind; locator: string | null; flags: string; edited: number; raw: string; proposal: number }[];
  const fixes: (PlaceFix & { toKind: LocatorKind; before: string })[] = [];
  const seen = new Set<number>();
  for (const r of rows) {
    if (seen.has(r.id) || (o.ids && !o.ids.includes(r.id))) continue;
    seen.add(r.id);
    const a = (JSON.parse(r.raw) as { anchor: AnchorLabels & { start_page?: number; end_page?: number } }).anchor;
    const src = a.label_source;
    if (!src) continue;
    const flags = JSON.parse(r.flags) as string[];
    const kept = flags.filter((f) => !PLACE_FLAGS.includes(f));
    const current = { kind: r.locator_kind, value: r.locator };
    const left = r.edited ? "edited" as const : r.proposal ? "proposal" as const : undefined;
    const push = (to: { kind: LocatorKind; value: string | null }, newFlags: string[], reason: string) => {
      if (to.value === current.value && to.kind === current.kind && JSON.stringify(newFlags) === JSON.stringify(flags)) return;
      fixes.push({ id: r.id, from: shown(current), to: shown(to), toKind: to.value ? to.kind : "none", flags: newFlags, reason, before: r.flags, ...(left ? { left } : {}) });
    };
    const unprinted = src === "file" || src === "unpaginated";
    if (unprinted && current.kind === "page" && current.value) {
      const start = typeof a.start_page === "number" ? a.start_page + 1 : null;
      const end = typeof a.end_page === "number" ? a.end_page + 1 : start;
      const position = start === null ? null : pageSpan(String(start), String(end));
      if (position !== null && current.value.replace(/-/g, "–") === position) {
        const to = structuralPlace(a.section);
        push(to, [...kept, ...anchorFlags(a, to)], `p. ${position} is the passage's file position, not a printed page (${src === "file" ? "the PDF's page numbers are file positions" : "the source has no printed pages"})`);
      } else {
        const flag = src === "file" ? "unverified_page" : "page_disagrees";
        push(current, [...flags.filter((f) => f !== "unverified_page" && f !== "page_disagrees"), flag],
          `p. ${current.value} was given, but ${src === "file" ? "the PDF's page numbering isn't pinned" : "the source has no printed pages"}: a person should check it`);
      }
    } else if ((PRINTED_SOURCES as readonly string[]).includes(src) && a.page_label && current.kind !== "page" && current.kind !== "kindle") {
      const to = { kind: "page" as const, value: pageSpan(a.page_label, a.end_page_label) };
      push(to, kept, `the source prints a page for the passage: p. ${to.value}`);
    } else if (src === "unpaginated" && !current.value && !flags.includes("unpaginated")) {
      push(current, [...kept, "unpaginated"], "the source has no printed pages or outline place for the passage");
    }
  }
  if (o.apply) {
    const actor = o.actor ?? "migrate";
    db.transaction(() => {
      const stamp = now();
      for (const f of fixes) {
        if (f.left) continue;
        const value = f.to === null ? null : parseLocator(f.to).value;
        const changed = db.prepare(`UPDATE quotes SET locator_kind = ?, locator = ?, flags = ?, grade = CASE WHEN status = 'unparsed' THEN grade ELSE ? END, updated_at = ?, updated_by = ?
          WHERE id = ? AND edited = 0 AND flags = ?`).run(f.toKind, value, JSON.stringify(f.flags), gradeOfFlags(f.flags), stamp, actor, f.id, f.before).changes;
        if (!changed) continue;
        db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'locator', ?, ?, ?, ?)")
          .run(f.id, stamp, JSON.stringify({ locator: f.from, flags: JSON.parse(f.before) }), JSON.stringify({ locator: f.to, flags: f.flags }), actor, f.reason);
      }
    })();
  }
  return fixes.map(({ toKind: _k, before: _b, ...f }) => f);
}
