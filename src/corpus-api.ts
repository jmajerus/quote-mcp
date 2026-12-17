import type http from "node:http";
import { adjustQuote, type Ends, whyFixed } from "./adjust.js";
import { addQuote, type AddQuoteArgs } from "./capture.js";
import { ToolError } from "./common.js";
import type { DB } from "./db.js";
import type { Capture } from "./mcp.js";
import { visible } from "./public.js";
import type { Published } from "./published.js";
import { locatorText } from "./queries.js";
import { readingKey, readingUuid } from "./readings.js";
import { HELD_SQL, type Held, PROMOTED } from "./selection.js";

/**
 * Routes for corpus-mcp's book reader, on the LAN only (docs/dev-briefs/holdings-and-quotes.md; corpus-mcp's
 * §3.4). The reader keeps highlighting quotes from its anchors and links each to quote-mcp's admin page; these
 * give it the quotes saved from one book, and save a selection as add_quote does.
 *
 *   GET  /api/corpus/quotes?book=<calibre_uuid or book_id>
 *        → { book, quotes: [{ id, kind, text, prose, note?, comment, tags, status, flags, locator, anchor, admin_path, not_adjustable }] }
 *        not_adjustable says why the quote's ends can't be moved (src/adjust.ts), or is null.
 *   POST /api/corpus/quotes  { work, text, file_page?, page_label?, comment?, tags?, request_id?, by? }
 *        file_page is the reader's page: the 1-based position in the book's file (a number, or a string of one), where
 *        corpus-mcp starts looking. page_label is the number printed on the page. Each one given is checked against
 *        where the passage is found. page is a deprecated name for file_page, kept for one release. null for any
 *        optional field is the same as leaving it out.
 *        → 201 with add_quote's answer when saved (position carries file_page and page_label), 200 when it was
 *          already (saved: false);
 *          422 { error: "no-match", message, closest, book } | { error: "ambiguous", books }
 *            | { error: "page-mismatch", message, given, found, book } | { error, message };
 *          502 { error: "corpus-unavailable" } when verify couldn't be reached
 *
 *   POST /api/corpus/quotes/<id>/adjust  { text, was, at?, request_id?, by? }    (and /api/papers/… and /api/readings/…)
 *        Moves the ends of a saved quote, as a person does by dragging its highlight's handles (src/adjust.ts). text is
 *        the words between the new ends; was, the words highlighted before; at, the new ends as the reader counts them:
 *        { start_page, start_offset, end_page, end_offset }, pages from 1.
 *        → 200 { saved: true, adjusted: id, anchored, warnings, quote, … }, or saved: false with a reason when there was
 *          nothing to change; 422 { error, message }: no-match as above, not-adjustable, changed (since the page was
 *          loaded), elsewhere (the words were found in another place), duplicate, too-long, no-quote; 502 and 503 as above
 *
 * The same for papers-mcp's reader (src/papers.ts), keyed by Zotero item:
 *
 *   GET  /api/papers/quotes?item=zotero:<library>/<key>
 *        → { item, quotes: [the same fields] }: the quotes checked against the item's PDFs, by the item papers-mcp named
 *          when the quote was saved, or the item its anchor names now.
 *   POST /api/papers/quotes  the same body and answers as POST /api/corpus/quotes, and the work must be a Zotero
 *        item. It's checked by papers-mcp whatever the copy of its items feed says (a PDF indexed since the last
 *        import), and papers-mcp is named in the quote's history. 400 when the work isn't a Zotero item; 503
 *        { error: "papers-off" } when papers-mcp is off here.
 *
 * The same for readings-mcp's reader (src/readings.ts), keyed by reading:
 *
 *   GET  /api/readings/quotes?reading=reading:<uuid>
 *        → { reading, quotes: [the same fields] }: the quotes checked against the reading, by the reading readings-mcp
 *          named when the quote was saved, or the reading its anchor names now. An excerpt's quotes belong to its shelf
 *          book's work, and are listed here by the reading all the same.
 *   POST /api/readings/quotes  the same body and answers as POST /api/papers/quotes, and the work must be a reading
 *        (reading:<uuid>). It's checked by readings-mcp whatever the copy of its items feed says. 400 when the work isn't a
 *        reading; 503 { error: "readings-off" } when readings-mcp is off here.
 *
 * Whether the public site shows each quote, for papers-mcp's and readings-mcp's admin Quotes pages (every anchored quote at once):
 *
 *   POST /api/papers/public  { ids: [917, 912, …] }    (GET /api/papers/public?ids=917,912 for a short list; /api/readings/public is the same)
 *        → { site, site_built_at, quotes: [{ quote_id, shown, held, promoted }] }
 *        site is the public snapshot's level: "quotes" (words shown), "catalogue" (works listed, no words), or "none"
 *        (no site, or no snapshot built yet); site_built_at is when the snapshot was built, or null. shown is whether
 *        the quote is in that snapshot, so it holds as of site_built_at. held is why the store holds it back now
 *        (src/selection.ts: tagged, agent, fragment, unchecked; or note, a note while the site doesn't share notes,
 *        and unparsed, a quote the import couldn't read), or null; a shown quote with a held reason, or an unshown
 *        one with none, changes at the next rebuild. promoted is whether a person promoted it (src/selection.ts), now. An id with no quote here is left out of quotes.
 *
 * GET /api/corpus/quotes, GET /api/papers/quotes, and GET /api/readings/quotes give the same { shown, held, promoted } as public on each quote,
 * and public_site and public_site_built_at (site and site_built_at above) beside quotes.
 */

const MAX_BODY = 64 * 1024;
/** The ids a public-status request may name: room for every anchored quote, many times today's thousand. */
const MAX_IDS = 50_000;
const MAX_IDS_BODY = 1024 * 1024;

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
}

/**
 * The quotes checked against one Calibre book, by its UUID or corpus-mcp book id, with the anchor kept for each:
 * one query, the fields the reader uses, rather than a full get_quote for each.
 */
export function bookQuotes(db: DB, book: string) {
  return { book, quotes: readerQuotes(db, "(json_extract(o.raw, '$.book.calibre_uuid') = @book OR json_extract(o.raw, '$.book.book_id') = @book)", { book }) };
}

/** The quotes checked against one Zotero item's PDFs at papers-mcp, by the item they were saved with or their anchor names. */
export function paperQuotes(db: DB, library: string, key: string) {
  const quotes = readerQuotes(db, `((json_extract(o.raw, '$.item.library') = @library AND json_extract(o.raw, '$.item.key') = @key)
    OR (json_extract(o.raw, '$.anchor.zotero.library') = @library AND json_extract(o.raw, '$.anchor.zotero.key') = @key))`, { library, key });
  return { item: { library, key }, quotes };
}

/** The quotes checked against one reading at readings-mcp, by the reading they were saved with or their anchor names. */
export function readingQuotes(db: DB, uuid: string) {
  const quotes = readerQuotes(db, `(lower(json_extract(o.raw, '$.reading.reading_uuid')) = @uuid OR lower(json_extract(o.raw, '$.anchor.reading_uuid')) = @uuid)`, { uuid: uuid.toLowerCase() });
  return { reading: readingKey(uuid), quotes };
}

/** The reader's fields for the quotes whose agent or corpus origin matches `where`, with each one's newest anchor. */
function readerQuotes(db: DB, where: string, params: Record<string, string>) {
  const rows = db.prepare(`SELECT q.id, q.kind, q.text, q.comment, q.status, q.flags, q.locator_kind, q.locator, o.raw,
      (SELECT json_group_array(tag) FROM (SELECT tag FROM quote_tags WHERE quote_id = q.id ORDER BY tag)) AS tags
    FROM quote_origins o JOIN quotes q ON q.id = o.quote_id
    WHERE o.kind IN ('agent', 'corpus') AND ${where}
    ORDER BY q.id, json_extract(o.raw, '$.anchor') IS NULL, o.imported_at DESC, o.rowid DESC`).all(params) as
    { id: number; kind: string; text: string; comment: string | null; status: string; flags: string; locator_kind: string; locator: string | null; raw: string; tags: string }[];
  const seen = new Set<number>();
  const quotes = [];
  for (const q of rows) {
    if (seen.has(q.id)) continue;
    seen.add(q.id);
    quotes.push({
      id: q.id, kind: q.kind, text: q.text, prose: q.text, ...(q.kind === "note" ? { note: q.comment } : {}),
      comment: q.comment, tags: JSON.parse(q.tags) as string[], status: q.status, flags: JSON.parse(q.flags) as string[],
      locator: locatorText(q.locator_kind, q.locator), anchor: (JSON.parse(q.raw) as { anchor?: unknown }).anchor ?? null, admin_path: `/admin/quotes/${q.id}`,
      not_adjustable: whyFixed({ ...q, flags: JSON.parse(q.flags) as string[] }, q.raw),
    });
  }
  return quotes;
}

/** A quote's public status: in the built snapshot or not, and what holds it back in the store now. */
export interface PublicStatus { quote_id: number; shown: boolean; held: StatusHeld | null; promoted: boolean }

/**
 * Why a record is held back: src/selection.ts's reasons, or one the site's rules give whatever a person does (src/public.ts):
 * "note", a note while the site doesn't share notes, and "unparsed", a quote the import couldn't read.
 */
export type StatusHeld = Held | "note" | "unparsed";

/** The public status of the quotes `ids` names that exist here, in one query to the store and one to the snapshot. */
export async function publicStatus(db: DB, ids: number[], snapshot: Published | null) {
  const json = JSON.stringify([...new Set(ids)]);
  // The snapshot's own rules, so a null held means the next build shows it.
  const rules = visible({ level: snapshot?.level ?? "catalogue", notes: snapshot?.notes ?? false });
  const rows = db.prepare(`SELECT q.id, COALESCE(${HELD_SQL}, CASE WHEN NOT ${rules} THEN (CASE q.kind WHEN 'note' THEN 'note' ELSE 'unparsed' END) END) AS held,
      COALESCE(${PROMOTED}, 0) AS promoted
    FROM json_each(?) j JOIN quotes q ON q.id = j.value ORDER BY q.id`).all(json) as { id: number; held: StatusHeld | null; promoted: number }[];
  const inSnapshot = new Set(snapshot && rows.length
    ? (await snapshot.store.all<{ id: number }>("SELECT r.id FROM json_each(?) j JOIN records r ON r.id = j.value WHERE r.kind = 'quote'", [json])).map((r) => r.id)
    : []);
  return {
    site: snapshot?.level ?? "none", site_built_at: snapshot?.builtAt || null,
    quotes: rows.map((r): PublicStatus => ({ quote_id: r.id, shown: inSnapshot.has(r.id), held: r.held, promoted: r.promoted === 1 })),
  };
}

/** A reader's quote list with the public site's level and build time beside quotes, and each quote's public status. */
async function withPublic<T extends { quotes: { id: number }[] }>(db: DB, answer: T, snapshot: (() => Promise<Published | null>) | undefined) {
  const status = await publicStatus(db, answer.quotes.map((q) => q.id), (await snapshot?.()) ?? null);
  const by = new Map(status.quotes.map((s) => [s.quote_id, s]));
  return {
    ...answer, public_site: status.site, public_site_built_at: status.site_built_at,
    quotes: answer.quotes.map((q) => ({ ...q, public: { shown: by.get(q.id)?.shown ?? false, held: by.get(q.id)?.held ?? null, promoted: by.get(q.id)?.promoted ?? false } })),
  };
}

/** The ids in ?ids= (a string, split at commas) or a POST body's ids (a list), or a ToolError saying what's wrong. */
function statusIds(value: unknown, query = false): number[] {
  const list = query && typeof value === "string" ? value.split(",").map((v) => v.trim()).filter(Boolean).map((v) => (/^\d+$/.test(v) ? Number(v) : v)) : value;
  if (!Array.isArray(list) || !list.every((v) => Number.isInteger(v) && (v as number) >= 1)) throw new ToolError("Send ids: a list of quote numbers.", { error: "bad-request" });
  if (list.length > MAX_IDS) throw new ToolError(`Send at most ${MAX_IDS} ids at once.`, { error: "bad-request" });
  return list as number[];
}

/** Answers /api/papers/public and /api/readings/public; the caller has checked the request came over the LAN. */
export async function handlePublicStatus(db: DB, snapshot: (() => Promise<Published | null>) | undefined, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  try {
    let ids: number[];
    if (req.method === "GET") ids = statusIds(url.searchParams.get("ids") ?? "", true);
    else if (req.method === "POST") {
      if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return send(res, 415, { error: "bad-request", message: "Send application/json." });
      const body = await readJson(req, MAX_IDS_BODY);
      ids = statusIds(body && typeof body === "object" && !Array.isArray(body) ? (body as { ids?: unknown }).ids : undefined);
    } else {
      res.writeHead(405, { allow: "GET, POST", "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Method not allowed." }));
      return;
    }
    return send(res, 200, await publicStatus(db, ids, (await snapshot?.()) ?? null));
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    send(res, 400, { ...error.data, error: "bad-request", message: error.message });
  }
}

async function readJson(req: http.IncomingMessage, max = MAX_BODY): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new ToolError("The body is too large.", { error: "bad-request" });
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ToolError("The body isn't JSON.", { error: "bad-request" });
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The add_quote arguments in a POST body, or a ToolError saying what's wrong. */
function quoteArgs(body: unknown): AddQuoteArgs & { by?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ToolError("Send { work, text, file_page?, page_label?, comment?, tags?, request_id?, by? }.", { error: "bad-request" });
  const b = body as Record<string, unknown>;
  if (!str(b.work)?.trim()) throw new ToolError("Send the work: a Calibre book id or UUID, a citekey, or a work key.", { error: "bad-request" });
  if (!str(b.text)?.trim()) throw new ToolError("Send the text to save.", { error: "bad-request" });
  // An optional field sent as null is one left out.
  for (const k of ["file_page", "page_label", "page", "comment", "tags", "request_id", "by"]) if (b[k] === null) delete b[k];
  // page is the deprecated name for file_page here: the reader's page.
  const filePage = (k: string) => {
    const v = b[k];
    if (v === undefined) return undefined;
    const n = typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
    if (typeof n === "number" && Number.isInteger(n) && n >= 1) return n;
    throw new ToolError(`${k} is a position in the book's file from 1, the reader's page.`, { error: "bad-request" });
  };
  const [file, legacy] = [filePage("file_page"), filePage("page")];
  if (file !== undefined && legacy !== undefined && file !== legacy) {
    throw new ToolError(`page (deprecated; it means file_page here) is ${legacy} but file_page is ${file}. Send file_page alone.`, { error: "page-mismatch" });
  }
  if (b.tags !== undefined && !(Array.isArray(b.tags) && b.tags.every((t) => typeof t === "string"))) throw new ToolError("tags is a list of strings.", { error: "bad-request" });
  for (const k of ["page_label", "comment", "request_id", "by"]) {
    if (b[k] !== undefined && typeof b[k] !== "string") throw new ToolError(`${k} is a string.`, { error: "bad-request" });
  }
  const fp = file ?? legacy;
  return { work: str(b.work)!, text: str(b.text)!, ...(fp !== undefined ? { file_page: fp } : {}), ...(str(b.page_label)?.trim() ? { page_label: str(b.page_label) } : {}),
    comment: str(b.comment), tags: b.tags as string[] | undefined, request_id: str(b.request_id), by: str(b.by)?.trim() || undefined };
}

/** The service whose Reader a request comes from. */
export type Reader = "corpus" | "papers" | "readings";

/** Answers /api/corpus/quotes, or with `reader` "papers" /api/papers/quotes and "readings" /api/readings/quotes; the caller has checked the request came over the LAN. */
export async function handleCorpusQuotes(db: DB, capture: Capture | undefined, req: http.IncomingMessage, res: http.ServerResponse, url: URL, reader: Reader = "corpus",
  snapshot?: () => Promise<Published | null>): Promise<void> {
  try {
    if (req.method === "GET" && reader === "readings") {
      const uuid = readingUuid(url.searchParams.get("reading") ?? "");
      if (!uuid) return send(res, 400, { error: "bad-request", message: "Send ?reading=reading:<uuid>." });
      return send(res, 200, await withPublic(db, readingQuotes(db, uuid), snapshot));
    }
    if (req.method === "GET" && reader === "papers") {
      const m = /^(?:zotero:)?((?:users|groups)\/\d+)\/([A-Z0-9]{8})$/i.exec(url.searchParams.get("item")?.trim() ?? "");
      if (!m) return send(res, 400, { error: "bad-request", message: "Send ?item=zotero:<library>/<key>, such as zotero:users/1/ABCD2345." });
      return send(res, 200, await withPublic(db, paperQuotes(db, m[1], m[2].toUpperCase()), snapshot));
    }
    if (req.method === "GET") {
      const book = url.searchParams.get("book")?.trim();
      if (!book) return send(res, 400, { error: "bad-request", message: "Send ?book=<calibre_uuid or book_id>." });
      return send(res, 200, await withPublic(db, bookQuotes(db, book), snapshot));
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "GET, POST", "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Method not allowed." }));
      return;
    }
    if (!capture) return send(res, 503, { error: "no-capture", message: "Saving quotes isn't set up on this server." });
    if (reader === "papers" && !capture.papers) return send(res, 503, { error: "papers-off", message: "papers-mcp is off here (PAPERS_BASE), so a paper's words can't be checked." });
    if (reader === "readings" && !capture.readings) return send(res, 503, { error: "readings-off", message: "readings-mcp is off here (READINGS_BASE), so a reading's words can't be checked." });
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return send(res, 415, { error: "bad-request", message: "Send application/json." });
    const { by, ...args } = quoteArgs(await readJson(req));
    const answer = await addQuote(capture.writer(), args, { corpus: capture.corpus, papers: capture.papers, readings: capture.readings, primary: capture.primary,
      refreshZotero: capture.refreshZotero, actor: readerActor(reader, by), ...(reader === "papers" ? { papersReader: true } : reader === "readings" ? { readingsReader: true } : {}),
      // A selection in a reader is a person's: stamped as one, by the person the reader names ("LAN" when it has none).
      reader: true, caller: { by: by && by.toLowerCase() !== "lan" ? by : "lan" } });
    return send(res, answer.saved ? 201 : 200, answer);
  } catch (error) {
    sendError(res, error);
  }
}

/** A refusal as its status and body; any other error is thrown on. */
function sendError(res: http.ServerResponse, error: unknown): void {
  if (!(error instanceof ToolError)) throw error;
  const code = String(error.data?.error ?? "not-saved");
  // data.message, when there is one, is the message without what the answer carries as data (the closest passages).
  send(res, code === "bad-request" ? 400 : code === "corpus-unavailable" ? 502 : code === "papers-off" || code === "readings-off" ? 503 : 422, { ...error.data, error: code, message: (error.data?.message as string | undefined) ?? error.message });
}

/** Who a reader's request is from, for the history: the service, and the person it names. */
const readerActor = (reader: Reader, by: string | undefined) => `${reader}-mcp${by ? `:${by}` : ""}`;

/** The path of a reader's request to move a quote's ends: which reader, and the quote. */
export const ADJUST_PATH = /^\/api\/(corpus|papers|readings)\/quotes\/(\d{1,15})\/adjust$/;

/** Answers POST /api/corpus/quotes/<id>/adjust, and papers' and readings'; the caller has checked the request came over the LAN. */
export async function handleAdjust(capture: Capture | undefined, req: http.IncomingMessage, res: http.ServerResponse, reader: Reader, id: number): Promise<void> {
  try {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Method not allowed." }));
      return;
    }
    if (!capture) return send(res, 503, { error: "no-capture", message: "Saving quotes isn't set up on this server." });
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return send(res, 415, { error: "bad-request", message: "Send application/json." });
    const body = await readJson(req);
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const bad = (message: string) => new ToolError(message, { error: "bad-request" });
    const [text, was] = [str(b.text), str(b.was)];
    if (!text?.trim() || !was?.trim()) throw bad("Send { text, was, at?, request_id?, by? }: the words between the new ends, and those highlighted before.");
    const at = b.at ?? undefined;
    const ends = ["start_page", "start_offset", "end_page", "end_offset"] as const;
    if (at !== undefined && !(typeof at === "object" && ends.every((k, i) => Number.isSafeInteger((at as Ends)[k]) && (at as Ends)[k] >= (i % 2 ? 0 : 1)))) {
      throw bad("at is { start_page, start_offset, end_page, end_offset }, pages from 1.");
    }
    const answer = await adjustQuote(capture.writer(), { id, text, was, at: at as Ends | undefined, request_id: str(b.request_id) },
      { corpus: capture.corpus, papers: capture.papers, readings: capture.readings, actor: readerActor(reader, str(b.by)?.trim()) });
    send(res, 200, answer);
  } catch (error) {
    sendError(res, error);
  }
}
