import type { DB } from "./db.js";
import { getMeta, now, setMeta } from "./db.js";
import { type CorpusClient, CorpusError, PAGES_TIMEOUT_MS, type SourcePage, type Verified } from "./capture.js";

/**
 * readings-mcp: saved web pages and articles, Markdown, DOCX, EPUB, uploaded PDFs, and Paperless scans of chapters
 * of shelf books (readings-mcp's PLAN.md, stage 5; docs/dev-briefs/readings-quotes.md). It answers the API papers-mcp
 * does (POST /api/verify, POST and DELETE /api/anchors, GET /api/anchors/changes), keyed by reading: reading:<uuid>.
 * Its anchors name their reading ({ reading_uuid, … }, and no zotero), which is how quote-mcp tells them from
 * corpus-mcp's (calibre_uuid) and papers-mcp's (zotero), and sends each back to the service that keeps it.
 *
 * A reading may be unfiled, filed as a Zotero item (relation "same"), or a chapter excerpt of a shelf book's Zotero
 * item (relation "excerpt_of"); one book may have several excerpts. add_quote sends a work to readings-mcp when the
 * copy of its items feed (reading_items, refreshed with each import) has it: a reading:<uuid> work, a Zotero item a
 * reading is filed as, or a shelf book with excerpts, which falls back to corpus-mcp or a typed quote when readings-mcp
 * hasn't the words. A Zotero item that is both a paper and a reading goes to papers-mcp first.
 *
 * Reflowable formats (HTML, Markdown, DOCX, EPUB) have no pages: a file_page is a location, one paragraph or heading;
 * page_label is null; and paragraph is the 1-based body paragraph, cited as "para. N" when there's no section.
 */

export const DEFAULT_READINGS_BASE = "http://readings-mcp.localdomain:8000";

/** How a reading stands to a Zotero item: filed as that item, or an excerpt (a chapter) of that shelf book. */
export interface ReadingZotero { library: string; key: string; relation: "same" | "excerpt_of" }

/** A reading as readings-mcp names it in its answers (ReadingRef). */
export interface ReadingRef {
  reading_uuid: string; key: string; zotero: ReadingZotero | null; title: string; authors: string[]; year: string | number | null;
  citekey: string | null; citekey_source?: "pinned" | "zotero" | "proposed" | null; format?: string | null; coverage?: string | null; excerpt_range?: string | null;
  /** UUIDs merged into this reading, should verify name them as the items feed does; read when present. */
  former_uuids?: string[];
}

/** One entry of readings-mcp's items feed: an active, indexed reading. */
export interface ReadingItem {
  reading_uuid: string; key: string; zotero: ReadingZotero | null; citekey: string | null; citekey_source: "pinned" | "zotero" | "proposed" | null;
  title: string; format: string | null; coverage: string | null; excerpt_range: string | null; sha256: string; indexed_at: string;
  /** The UUIDs of readings merged into this one (readings-mcp's aliases), as its holdings feed names them too. */
  former_uuids?: string[];
}

/** readings-mcp's base URL from READINGS_BASE, or null when it's "off". */
export function readingsConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string } | null {
  const base = env.READINGS_BASE?.trim() || DEFAULT_READINGS_BASE;
  return base.toLowerCase() === "off" ? null : { baseUrl: base.replace(/\/+$/, "") };
}

/** Whether an anchor is readings-mcp's: it names a reading. Checked before papers-mcp's (src/papers.ts isPaperAnchor). */
export const isReadingAnchor = (anchor: unknown): boolean =>
  typeof anchor === "object" && anchor !== null && typeof (anchor as { reading_uuid?: unknown }).reading_uuid === "string";

/** A reading's key, as readings-mcp takes it back. */
export const readingKey = (uuid: string) => `reading:${uuid.toLowerCase()}`;

/** reading:<uuid>, or a bare UUID: the UUID, lower-cased. */
export function readingUuid(key: string): string | null {
  const m = /^(?:reading:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(key.trim());
  return m ? m[1].toLowerCase() : null;
}

/** readings-mcp's GET /api/csl answer: the reading's CSL item, by its citekey, from its own metadata (local) or Zotero's (holdings). */
export interface ReadingCsl {
  key: string; citekey: string | null; citekey_source: "pinned" | "zotero" | "proposed" | null; csl_source: string | null;
  item: Record<string, unknown>;
}

/** readings-mcp's client, with its items feed. */
export interface ReadingsClient extends CorpusClient {
  kind: "readings";
  /** A reading's CSL item (GET /api/csl), or null when readings-mcp has no such reading. */
  csl(key: string): Promise<ReadingCsl | null>;
  /** The items feed, or null when it hasn't changed since the ETag given. */
  itemsFeed(etag?: string): Promise<{ etag: string | null; items: ReadingItem[] } | null>;
}

/**
 * readings-mcp's API, as a CorpusClient: verify takes the reading where corpus-mcp takes the book, and answers with the
 * reading (ReadingRef) where corpus-mcp answers with the book. Its no-reading error is passed on as no-book, and
 * ambiguous's readings as books, so add_quote reads every service's answers the same way. verify is tried once more
 * when readings-mcp can't be reached, as corpus-mcp's is.
 */
export function readingsClient({ baseUrl, timeoutMs = 20_000, retryDelayMs = 3_000, fetchImpl = fetch }: { baseUrl: string; timeoutMs?: number; retryDelayMs?: number; fetchImpl?: typeof fetch }): ReadingsClient {
  const call = async (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}, ms = timeoutMs) => {
    try {
      return await fetchImpl(`${baseUrl}${path}`, {
        method, headers: payload === undefined ? headers : { ...headers, "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(ms),
      });
    } catch (error) {
      throw new CorpusError(0, `readings-mcp unreachable at ${baseUrl}: ${(error as Error).message}`);
    }
  };
  const request = async (method: string, path: string, payload?: unknown, ms = timeoutMs) => {
    const res = await call(method, path, payload, {}, ms);
    if (res.status === 204) return null as never;
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const error = body?.error === "no-reading" ? { ...body, error: "no-book" } : body?.error === "ambiguous" ? { ...body, books: body.readings } : body;
      throw new CorpusError(res.status, `readings-mcp ${method} ${path} answered ${res.status}${body?.error ? `: ${body.error}` : ""}`, error);
    }
    return body as never;
  };
  const verifyOnce = async (r: { book: string; text: string; file_page?: number }): Promise<Verified> => {
    const v = (await request("POST", "/api/verify", { reading: r.book, text: r.text, ...(r.file_page ? { file_page: r.file_page } : {}) })) as Record<string, unknown>;
    return { ...v, book: readingAsBook(v.reading as ReadingRef) } as unknown as Verified;
  };
  return {
    baseUrl, kind: "readings", name: "readings-mcp", noun: "the reading's text",
    verify: async (r) => {
      try {
        return await verifyOnce(r);
      } catch (error) {
        if (!(error instanceof CorpusError) || error.status !== 0) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        return verifyOnce(r);
      }
    },
    anchor: (quoteId, anchor) => request("POST", "/api/anchors", { quote_id: quoteId, anchor }),
    anchorChanges: (since) => request("GET", `/api/anchors/changes?since=${since}`),
    // The Reader's pages, which readings-mcp serves on its admin path (LAN only, as this client is); source is the anchor's reading_uuid.
    pages: async (uuid, start, count) => ((await request("GET", `/admin/readings/${encodeURIComponent(uuid)}/pages?start=${start}&count=${count}`, undefined, PAGES_TIMEOUT_MS)) as { pages: SourcePage[] }).pages,
    // readings-mcp keeps no quotes of its own: there's nothing to take over.
    quotes: async () => [],
    dropAnchor: async (quoteId) => {
      try {
        await request("DELETE", `/api/anchors/${quoteId}`);
      } catch (error) {
        if (!(error instanceof CorpusError && error.status === 404)) throw error;
      }
    },
    csl: async (key) => {
      try {
        const answer = (await request("GET", `/api/csl?reading=${encodeURIComponent(key)}`)) as ReadingCsl | null;
        return answer && typeof answer.item === "object" && answer.item !== null ? answer : null;
      } catch (error) {
        if (error instanceof CorpusError && error.status === 404) return null;
        throw error;
      }
    },
    itemsFeed: async (etag) => {
      const res = await call("GET", "/api/readings/items", undefined, etag ? { "if-none-match": etag } : {});
      if (res.status === 304) {
        await res.body?.cancel();
        return null;
      }
      const body = (await res.json().catch(() => null)) as { items?: ReadingItem[] } | null;
      if (!res.ok || !Array.isArray(body?.items)) throw new CorpusError(res.status, `readings-mcp GET /api/readings/items answered ${res.status}`, body as Record<string, unknown> | null);
      return { etag: res.headers.get("etag"), items: body.items };
    },
  };
}

/**
 * A reading in the shape add_quote reads a Calibre book in (corpus-mcp's Book), for messages: its book_id is the key
 * readings-mcp takes back (reading:<uuid>). It has no Calibre UUID, so no Calibre book is kept for it; its work comes
 * from the reading itself (src/capture.ts readingWork), not from this.
 */
export function readingAsBook(ref: ReadingRef) {
  return { calibre_uuid: "", book_id: ref.key || readingKey(ref.reading_uuid), title: ref.title, authors: ref.authors ?? [], year: ref.year ?? null, citekey: ref.citekey,
    zotero: null, reading: true };
}

/** A reading in the copy of readings-mcp's items feed, by its UUID. */
export function readingItem(db: DB, uuid: string): ReadingItem | undefined {
  const data = db.prepare("SELECT data FROM reading_items WHERE reading_uuid = ?").pluck().get(uuid) as string | undefined;
  return data ? (JSON.parse(data) as ReadingItem) : undefined;
}

/** A reading in the copy of readings-mcp's items feed, by the citekey it has there (pinned, from Zotero, or proposed). */
export function readingByCitekey(db: DB, citekey: string): ReadingItem | undefined {
  const data = db.prepare("SELECT data FROM reading_items WHERE json_extract(data, '$.citekey') = ? ORDER BY reading_uuid LIMIT 1").pluck().get(citekey) as string | undefined;
  return data ? (JSON.parse(data) as ReadingItem) : undefined;
}

/**
 * How readings-mcp holds a Zotero item, by the copy of its items feed: "same" when a reading is filed as the item,
 * "excerpt_of" when the item is a shelf book with excerpts there, or null when it holds neither.
 */
export function readingRelation(db: DB, library: string, key: string): "same" | "excerpt_of" | null {
  const relations = db.prepare("SELECT DISTINCT relation FROM reading_items WHERE zotero_library = ? AND zotero_key = ?").pluck().all(library, key) as string[];
  return relations.includes("same") ? "same" : relations.includes("excerpt_of") ? "excerpt_of" : null;
}

/** The reading filed as a Zotero item ("same"), by the copy of the items feed. */
export function readingFiledAs(db: DB, library: string, key: string): ReadingItem | undefined {
  const data = db.prepare("SELECT data FROM reading_items WHERE zotero_library = ? AND zotero_key = ? AND relation = 'same' ORDER BY reading_uuid LIMIT 1").pluck().get(library, key) as string | undefined;
  return data ? (JSON.parse(data) as ReadingItem) : undefined;
}

/**
 * Brings the copy of readings-mcp's items feed up to date: the readings it lists replace those kept. Run with each
 * import; the feed's ETag is kept, so an unchanged feed is one short request.
 */
export async function refreshReadingItems(db: DB, readings: ReadingsClient): Promise<{ items: number; unchanged: boolean }> {
  const feed = await readings.itemsFeed(getMeta(db, "readings_items_etag"));
  if (!feed) return { items: db.prepare("SELECT COUNT(*) FROM reading_items").pluck().get() as number, unchanged: true };
  const stamp = now();
  db.transaction(() => {
    db.prepare("DELETE FROM reading_items").run();
    const add = db.prepare("INSERT OR REPLACE INTO reading_items (reading_uuid, zotero_library, zotero_key, relation, data, fetched_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const item of feed.items) {
      if (typeof item.reading_uuid !== "string") continue;
      add.run(item.reading_uuid.toLowerCase(), item.zotero?.library ?? null, item.zotero?.key ?? null, item.zotero?.relation ?? null, JSON.stringify(item), stamp);
    }
    if (feed.etag) setMeta(db, "readings_items_etag", feed.etag);
  })();
  return { items: feed.items.length, unchanged: false };
}

/** Keeps readings-mcp's CSL item for a reading, for cite_quote; nothing when readings-mcp has no such reading. */
export async function keepReadingCsl(db: DB, readings: ReadingsClient, uuid: string): Promise<boolean> {
  const answer = await readings.csl(readingKey(uuid));
  if (!answer) return false;
  db.prepare(`INSERT INTO reading_csl (reading_uuid, data, fetched_at) VALUES (?, ?, ?)
    ON CONFLICT (reading_uuid) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`).run(uuid.toLowerCase(), JSON.stringify(answer), now());
  return true;
}

/**
 * Brings the CSL item of each reading a work not yet in Zotero was quoted from up to date: corrected metadata, a pinned
 * citekey. Run with each import, after the items feed. A filed reading's work is cited from Zotero, so it isn't asked for.
 */
export async function refreshReadingCsl(db: DB, readings: ReadingsClient): Promise<{ readings: number; kept: number; failed: string[] }> {
  const uuids = db.prepare(`SELECT DISTINCT lower(o.ref) FROM work_origins o JOIN works w ON w.id = o.work_id
    WHERE o.kind = 'reading' AND w.match != 'zotero' ORDER BY 1`).pluck().all() as string[];
  let kept = 0;
  const failed: string[] = [];
  for (const uuid of uuids) {
    try {
      if (await keepReadingCsl(db, readings, uuid)) kept++;
    } catch (error) {
      failed.push(`${readingKey(uuid)}: ${(error as Error).message}`);
    }
  }
  return { readings: uuids.length, kept, failed };
}
