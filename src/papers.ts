import type { DB } from "./db.js";
import { getMeta, now, setMeta } from "./db.js";
import { type CorpusClient, CorpusError, PAGES_TIMEOUT_MS, type SourcePage, type Verified } from "./capture.js";
import { isReadingAnchor } from "./readings.js";

/**
 * papers-mcp: the text of Zotero items' PDFs (papers-mcp's PLAN.md, stage 5). It answers the same API as corpus-mcp
 * (POST /api/verify, POST and DELETE /api/anchors, GET /api/anchors/changes), keyed by Zotero item rather than
 * Calibre book, so add_quote checks a paper's words the way it checks a book's, and the anchors are kept and followed
 * the same way. Its anchors name their item ({ zotero: { library, key }, attachment, … }), which is how quote-mcp
 * tells them from corpus-mcp's (calibre_uuid) and sends each back to the service that keeps it.
 *
 * add_quote sends a Zotero item to papers-mcp when papers-mcp has indexed a PDF of it, and to corpus-mcp otherwise:
 * GET /api/papers/items lists the indexed items, and the import keeps a copy in paper_items (refreshPaperItems), so
 * choosing costs no request. An item with both a PDF here and a Calibre book goes to papers-mcp, where stage 6 moves
 * papers.
 */

export const DEFAULT_PAPERS_BASE = "http://papers-mcp.localdomain:8000";

/** A Zotero item as papers-mcp names it in its answers. */
export interface ItemRef { library: string; key: string; title: string; citekey: string | null }

/** One entry of papers-mcp's items feed: an item with at least one indexed PDF. */
export interface PaperItem {
  library: string; key: string; citekey: string | null; indexed_at: string; sha256: string;
  pdfs: { attachment: string; sha256: string; indexed_at: string }[];
}

/** papers-mcp's base URL from PAPERS_BASE, or null when it's "off". */
export function papersConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string } | null {
  const base = env.PAPERS_BASE?.trim() || DEFAULT_PAPERS_BASE;
  return base.toLowerCase() === "off" ? null : { baseUrl: base.replace(/\/+$/, "") };
}

/**
 * Whether an anchor is papers-mcp's (it names a Zotero item) rather than corpus-mcp's (a Calibre book). A readings-mcp
 * anchor names its reading (reading_uuid) and is never papers-mcp's, even should it carry a zotero object.
 */
export const isPaperAnchor = (anchor: unknown): boolean =>
  typeof anchor === "object" && anchor !== null && !isReadingAnchor(anchor)
  && typeof (anchor as { zotero?: unknown }).zotero === "object" && (anchor as { zotero?: unknown }).zotero !== null;

/** The service that keeps an anchor: readings-mcp a reading's, papers-mcp a paper's, corpus-mcp any other. */
export type AnchorService = "corpus" | "papers" | "readings";
export const anchorService = (anchor: unknown): AnchorService => (isReadingAnchor(anchor) ? "readings" : isPaperAnchor(anchor) ? "papers" : "corpus");

/** Whether this client keeps this anchor: readings-mcp a reading's, papers-mcp a paper's, corpus-mcp any other. */
export const keepsAnchor = (client: CorpusClient, anchor: unknown): boolean => (client.kind ?? "corpus") === anchorService(anchor);

/** papers-mcp's client, with its items feed. */
export interface PapersClient extends CorpusClient {
  kind: "papers";
  /** The items feed, or null when it hasn't changed since the ETag given. */
  itemsFeed(etag?: string): Promise<{ etag: string | null; items: PaperItem[] } | null>;
}

/**
 * papers-mcp's API, as a CorpusClient: verify takes the item where corpus-mcp takes the book, and answers with the item
 * (ItemRef) where corpus-mcp answers with the book. Its no-item error is passed on as no-book, and ambiguous's items
 * as books, so add_quote reads both services' answers the same way. verify is tried once more when papers-mcp can't
 * be reached, as corpus-mcp's is.
 */
export function papersClient({ baseUrl, timeoutMs = 20_000, retryDelayMs = 3_000, fetchImpl = fetch }: { baseUrl: string; timeoutMs?: number; retryDelayMs?: number; fetchImpl?: typeof fetch }): PapersClient {
  const call = async (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}, ms = timeoutMs) => {
    try {
      return await fetchImpl(`${baseUrl}${path}`, {
        method, headers: payload === undefined ? headers : { ...headers, "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(ms),
      });
    } catch (error) {
      throw new CorpusError(0, `papers-mcp unreachable at ${baseUrl}: ${(error as Error).message}`);
    }
  };
  const request = async (method: string, path: string, payload?: unknown, ms = timeoutMs) => {
    const res = await call(method, path, payload, {}, ms);
    if (res.status === 204) return null as never;
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const error = body?.error === "no-item" ? { ...body, error: "no-book" } : body?.error === "ambiguous" ? { ...body, books: body.items } : body;
      throw new CorpusError(res.status, `papers-mcp ${method} ${path} answered ${res.status}${body?.error ? `: ${body.error}` : ""}`, error);
    }
    return body as never;
  };
  const verifyOnce = async (r: { book: string; text: string; file_page?: number }): Promise<Verified> => {
    const v = (await request("POST", "/api/verify", { item: r.book, text: r.text, ...(r.file_page ? { file_page: r.file_page } : {}) })) as Record<string, unknown>;
    return { ...v, book: paperAsBook(v.item as ItemRef) } as unknown as Verified;
  };
  return {
    baseUrl, kind: "papers", name: "papers-mcp", noun: "the paper's PDF",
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
    // The Reader's pages, which papers-mcp serves on its admin path (LAN only, as this client is).
    pages: async (attachment, start, count) => ((await request("GET", `/admin/papers/${encodeURIComponent(attachment)}/pages?start=${start}&count=${count}`, undefined, PAGES_TIMEOUT_MS)) as { pages: SourcePage[] }).pages,
    // papers-mcp keeps no quotes of its own: there's nothing to take over.
    quotes: async () => [],
    dropAnchor: async (quoteId) => {
      try {
        await request("DELETE", `/api/anchors/${quoteId}`);
      } catch (error) {
        if (!(error instanceof CorpusError && error.status === 404)) throw error;
      }
    },
    itemsFeed: async (etag) => {
      const res = await call("GET", "/api/papers/items", undefined, etag ? { "if-none-match": etag } : {});
      if (res.status === 304) {
        await res.body?.cancel();
        return null;
      }
      const body = (await res.json().catch(() => null)) as { items?: PaperItem[] } | null;
      if (!res.ok || !Array.isArray(body?.items)) throw new CorpusError(res.status, `papers-mcp GET /api/papers/items answered ${res.status}`, body as Record<string, unknown> | null);
      return { etag: res.headers.get("etag"), items: body.items };
    },
  };
}

/**
 * A paper in the shape add_quote reads a Calibre book in (corpus-mcp's Book), with its Zotero item as the match, so the
 * quote's work is the item's work. Its book_id is the key papers-mcp takes back (zotero:<library>/<key>); it has no
 * Calibre UUID, so no Calibre book is kept for it.
 */
export function paperAsBook(item: ItemRef) {
  return { calibre_uuid: "", book_id: `zotero:${item.library}/${item.key}`, title: item.title, authors: [], year: null, citekey: item.citekey,
    zotero: { library: item.library, key: item.key }, paper: true };
}

/** Whether papers-mcp has indexed a PDF of this Zotero item, by the copy of its items feed the import keeps. */
export function hasPaper(db: DB, library: string, key: string): boolean {
  return db.prepare("SELECT 1 FROM paper_items WHERE library = ? AND key = ?").get(library, key) !== undefined;
}

/**
 * Brings the copy of papers-mcp's items feed up to date: the items it lists replace those kept. Run with each import;
 * the feed's ETag is kept, so an unchanged feed is one short request.
 */
export async function refreshPaperItems(db: DB, papers: PapersClient): Promise<{ items: number; unchanged: boolean }> {
  const feed = await papers.itemsFeed(getMeta(db, "papers_items_etag"));
  if (!feed) return { items: db.prepare("SELECT COUNT(*) FROM paper_items").pluck().get() as number, unchanged: true };
  const stamp = now();
  db.transaction(() => {
    db.prepare("DELETE FROM paper_items").run();
    const add = db.prepare("INSERT OR REPLACE INTO paper_items (library, key, data, fetched_at) VALUES (?, ?, ?, ?)");
    for (const item of feed.items) add.run(item.library, item.key, JSON.stringify(item), stamp);
    if (feed.etag) setMeta(db, "papers_items_etag", feed.etag);
  })();
  return { items: feed.items.length, unchanged: false };
}
