import { readSynset } from "./wordnet.js";
import Database from "better-sqlite3";
import { citedKey, citekeyOf, cslType, zoteroItemType, zoteroToCsl } from "./csl.js";
import type { DB } from "./db.js";
import { HOME_SCHEME, RELATION_LABEL, RELATION_TYPE, SEARCH_RELATIONS, ToolError, ftsQuery, pickConcept, relatedIds, tagResolver, type SearchRelation } from "./common.js";
import type { ApiItem } from "./zotero.js";
import { quoteLabel, readProvenance } from "./provenance.js";
import { HELD_SQL, REFERS_BACK_SQL, publicChoice } from "./selection.js";

export { RELATION_LABEL, SEARCH_RELATIONS, ToolError, ftsQuery, type SearchRelation };

/**
 * Read-only queries over the quote store, shared by the MCP tools and the admin pages. Unparsed quotes
 * (grade C, waiting for a person to split them) are left out of search unless asked for. Notes (your own
 * words, with no quoted text) are found beside quotes unless a kind is asked for.
 */


/** Labels and alternative labels of concepts still in the vocabulary, for the OCR word list. */
export function conceptLabels(db: DB): string[] {
  const rows = db.prepare("SELECT label, alt_labels FROM concepts WHERE status != 'retired'").all() as { label: string; alt_labels: string }[];
  return rows.flatMap((row) => [row.label, ...(JSON.parse(row.alt_labels) as string[])]);
}

export function openReadOnly(path = process.env.QUOTE_DB ?? "data/quotes.db"): DB {
  try {
    return new Database(path, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new Error(`Cannot open the quote store ${path} (${(error as Error).message}). Run the import first.`);
  }
}

export const json = <T>(v: string | null | undefined, fallback: T): T => (v ? (JSON.parse(v) as T) : fallback);


export interface WorkSummary {
  id: number; title: string; authors: string[]; year: string | null; match: string; zotero_library: string | null; zotero_key: string | null; citekey: string | null;
}

export function workSummary(db: DB, workId: number | null): WorkSummary | null {
  if (workId === null) return null;
  const w = db.prepare("SELECT * FROM works WHERE id = ?").get(workId) as Record<string, unknown> | undefined;
  if (!w) return null;
  return {
    id: w.id as number, title: w.title as string, authors: json(w.authors as string, []), year: (w.year as string) ?? null, match: w.match as string,
    zotero_library: (w.zotero_library as string) ?? null, zotero_key: (w.zotero_key as string) ?? null, citekey: zoteroData(db, w.zotero_library as string, w.zotero_key as string)?.citekey ?? null,
  };
}

function zoteroData(db: DB, library: string | null, key: string | null) {
  if (!library || !key) return null;
  const row = db.prepare("SELECT data FROM zotero_items WHERE library = ? AND key = ?").get(library, key) as { data: string } | undefined;
  if (!row) return null;
  const data = JSON.parse(row.data) as ApiItem["data"] & Record<string, unknown>;
  return { data, citekey: citekeyOf(data) };
}

/**
 * The works a key names, for search_quotes' work: any key holdings-mcp's find_work gives for a work, or null for
 * anything else (part of a title, an item key, a citekey), which is matched as before.
 * - quote:<work id>: that work, or the one it was filed into since.
 * - zotero:<library>/<key>: the work matched to the item, or filed from it, and a work quoted from a Calibre book
 *   corpus-mcp has matched to the item but not yet folded into it here.
 * - calibre:<uuid> (or the bare UUID), or a Calibre book id such as main:42: the work quoted from that book, and the
 *   work of the Zotero item corpus-mcp matched the book to.
 * - reading:<uuid>: the work quoted from that reading, and the work of the Zotero item readings-mcp links it to (the
 *   item it's filed as, or for an excerpt, its shelf book: that book's quotes from other sources come too).
 */
export function worksForKey(db: DB, work: string): number[] | null {
  const k = work.trim();
  const ids = (sql: string, ...params: unknown[]) => db.prepare(sql).pluck().all(...params) as number[];
  // A Calibre book's works, by the UUIDs of the books kept in calibre_books.
  const byBooks = (uuids: string[]) => uuids.flatMap((uuid) => ids(`
    SELECT work_id FROM work_origins WHERE kind = 'calibre' AND ref = ? COLLATE NOCASE
    UNION SELECT w.id FROM works w JOIN calibre_books c ON w.zotero_library = json_extract(c.data, '$.zotero.library')
      AND w.zotero_key = json_extract(c.data, '$.zotero.key') WHERE c.calibre_uuid = ?`, uuid, uuid));
  const quote = /^quote:(\d+)$/i.exec(k);
  if (quote) return ids("SELECT id FROM works WHERE id = ? UNION SELECT work_id FROM work_origins WHERE kind = 'work' AND ref = ?", Number(quote[1]), quote[1]);
  const zotero = /^zotero:((?:users|groups)\/\d+)\/([A-Z0-9]{8})$/i.exec(k);
  if (zotero) {
    const [library, key] = [zotero[1], zotero[2].toUpperCase()];
    return ids(`SELECT id FROM works WHERE zotero_library = ? AND zotero_key = ?
      UNION SELECT work_id FROM work_origins WHERE kind = 'zotero' AND ref = ?
      UNION SELECT o.work_id FROM work_origins o JOIN calibre_books c ON c.calibre_uuid = o.ref
        WHERE o.kind = 'calibre' AND json_extract(c.data, '$.zotero.library') = ? AND json_extract(c.data, '$.zotero.key') = ? COLLATE NOCASE`,
      library, key, `${library}:${key}`, library, key);
  }
  // A reading's works: its own, wherever it was folded since, and its Zotero item's, by the copy of readings-mcp's items feed.
  const byReading = (uuid: string) => ids(`SELECT work_id FROM work_origins WHERE kind = 'reading' AND ref = ? COLLATE NOCASE
    UNION SELECT w.id FROM works w JOIN reading_items r ON w.zotero_library = r.zotero_library AND w.zotero_key = r.zotero_key WHERE r.reading_uuid = ?`, uuid, uuid);
  const reading = /^reading:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(k);
  if (reading) return byReading(reading[1]);
  const uuid = /^(?:calibre:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(k);
  if (uuid) return [...new Set([...byBooks([uuid[1]]), ...(k.startsWith("calibre:") ? [] : byReading(uuid[1]))])];
  // A Calibre book id, as corpus-mcp gives it: <library>:<number>.
  // One no book here has is left to the other matches: a citekey can look like one ("smith:2020").
  if (/^[a-z][\w-]*:\d+$/i.test(k)) {
    const books = db.prepare("SELECT calibre_uuid FROM calibre_books WHERE book_id = ?").pluck().all(k) as string[];
    if (books.length) return [...new Set(byBooks(books))];
  }
  return null;
}

export function locatorText(kind: string, value: string | null): string | null {
  if (!value) return null;
  if (kind === "kindle") return `Kindle loc. ${value}`;
  if (kind === "chapter") return `chap. ${value}`;
  if (kind === "section") return `sec. ${value}`;
  if (kind === "paragraph") return `para. ${value}`;
  return /[–-]/.test(value) ? `pp. ${value}` : `p. ${value}`;
}

const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
  "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS_WORDS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** A number written in words, one to ninety-nine: "seven", "Twenty-Two", "thirty one". Null for anything else. */
function wordNumber(words: string): number | null {
  const m = /^([a-z]+)(?:[-\s]+([a-z]+))?$/i.exec(words.trim());
  if (!m) return null;
  const first = m[1].toLowerCase(), second = m[2]?.toLowerCase();
  const tens = TENS_WORDS.indexOf(first);
  if (tens >= 0) {
    if (!second) return (tens + 2) * 10;
    const unit = NUMBER_WORDS.indexOf(second);
    return unit >= 0 && unit < 9 ? (tens + 2) * 10 + unit + 1 : null;
  }
  const n = NUMBER_WORDS.indexOf(first);
  return n >= 0 && !second ? n + 1 : null;
}

/**
 * A named number ("Chapter 7.2", "Chapter IV", "Chapter Twenty-Two", "Part One"): digits as they are, roman
 * numerals in capitals, words as digits. Words may run to two ("Chapter Twenty Two"); when two don't make a
 * number, the first alone may ("Chapter Twenty Questions" is 20). Null when it isn't a number.
 */
function namedNumber(n: string): string | null {
  if (/^\d/.test(n)) return n;
  if (/^[ivxlc]+$/i.test(n)) return n.toUpperCase();
  const words = wordNumber(n) ?? wordNumber(n.split(/[-\s]+/)[0]);
  return words === null ? null : String(words);
}

/** What follows "Chapter", "Section" or "Part": a number in digits, roman numerals, or up to two words. */
const NAMED_NUMBER = String.raw`(\d+(?:\.\d+)*|[ivxlc]+(?=$|[\s.:,;–—-])|[a-z]+(?:[-\s][a-z]+)?)`;

const CHAPTER_NAMED = new RegExp(String.raw`^(?:chapter|chap\.?|ch\.?)\s+${NAMED_NUMBER}(?=$|[\s.:,;–—-])`, "i");

/** A chapter's number in one outline title: "7.2 Watching", "Chapter 1: If We Succeed", "CHAPTER SEVEN", "Chapter IV". */
function chapterNumber(title: string): string | null {
  const t = title.trim();
  const named = CHAPTER_NAMED.exec(t);
  if (named) return namedNumber(named[1]);
  // A number in words leads the title, set off by a dash or colon: "Seven - Reconciliation", "Three: Breathing",
  // "Twenty-Two: The Mother's Contribution to Society".
  const spelled = /^([a-z]+(?:[-\s][a-z]+)?)\s*[-–—:]\s+\S/i.exec(t);
  const word = spelled ? wordNumber(spelled[1]) : null;
  if (word !== null) return String(word);
  // A bare number leads the title: "7.2 Watching", "1. If We Succeed". A year ("1984") isn't a chapter.
  const bare = /^(\d{1,3}(?:\.\d+)*)\.?(?=$|[\s:–—-])/.exec(t);
  return bare ? bare[1] : null;
}

/**
 * The chapter locator for a place in an EPUB, from corpus-mcp's section path (outline titles joined with " › "):
 * the number of the deepest numbered title ("Part Two › 7 Watching › 7.2 The Glass Office" is 7.2), or, when no
 * title is numbered, the deepest title itself. Null for no section.
 */
export function chapterLocator(section: string | null | undefined): string | null {
  // EPUB titles carry invisible break hints ("7.\u200b2 The Chinese Panopticon"): a zero-width space or joiner,
  // a word joiner, a soft hyphen, a byte-order mark. They'd split the number, so they go first.
  const titles = titlesOf(section);
  if (!titles.length) return null;
  for (let i = titles.length - 1; i >= 0; i--) {
    const n = chapterNumber(titles[i]);
    if (n) return n;
  }
  return titles.at(-1)!.replace(/[\s.:;,]+$/, "").slice(0, 200);
}

/** A locator kind the store keeps (quotes.locator_kind). */
export type LocatorKind = "page" | "kindle" | "chapter" | "section" | "paragraph" | "none";

/** A place in a source's outline, for a source with no printed pages: a chapter, or a section (numbered or titled). */
export interface Structural { kind: "chapter" | "section"; value: string }

const SECTION_NAMED = new RegExp(String.raw`^(?:section|sect?\.|§+)\s*${NAMED_NUMBER}(?=$|[\s.:,;–—-])`, "i");
const PART_NAMED = new RegExp(String.raw`^(?:part|pt\.)\s*${NAMED_NUMBER}(?=$|[\s.:,;–—-])`, "i");

/**
 * A section's number in one outline title: "7.2 Watching", "Section 3", "§ 4"; with parts, "Part II" too (a part
 * is the place only when nothing deeper is: "Part One › Introduction" is the Introduction).
 */
function sectionNumber(title: string, parts = false): string | null {
  const t = title.trim();
  const named = SECTION_NAMED.exec(t) ?? (parts ? PART_NAMED.exec(t) : null);
  if (named) return namedNumber(named[1]);
  // A dotted number leads the title: "7.2 Watching", "2.3.1 Scope". A chapter of its own ("Chapter 7.2") stays a chapter.
  const dotted = /^(\d{1,3}(?:\.\d+)+)\.?(?=$|[\s:–—-])/.exec(t);
  return dotted && !/^(?:chapter|chap\.?|ch\.?)\s/i.test(t) ? dotted[1] : null;
}

/**
 * The locator for a place in a source with no printed pages, from its section path (outline titles joined with
 * " › "): the deepest numbered title's number, as a section ("sec. 7.2", "Section 3", "Part II") or a chapter
 * ("chap. 7", "Chapter IV", "Seven - …"); or, when no title is numbered, the deepest title as a section
 * ("sec. Introduction"). Null for no section. Titles that are file names (isFileNameTitle) are no place to cite and
 * are passed over. docs/dev-briefs/unpaginated-locators.md §6.3.
 */
export function structuralLocator(section: string | null | undefined): Structural | null {
  const titles = titlesOf(section).filter((t) => !isFileNameTitle(t));
  if (!titles.length) return null;
  for (let i = titles.length - 1; i >= 0; i--) {
    const sec = sectionNumber(titles[i], i === titles.length - 1);
    if (sec) return { kind: "section", value: sec };
    const chap = chapterNumber(titles[i]);
    if (chap) return { kind: "chapter", value: chap };
  }
  return { kind: "section", value: titles.at(-1)!.replace(/[\s.:;,]+$/, "").slice(0, 200) };
}

const FILE_EXT = "pdf|docx?|odt|rtf|txt|tex|indd|qxd|epub|mobi|html?|ps";

/**
 * Whether an outline title is a file name rather than a heading: "Sibley 1965.pdf", or a temp file a publishing
 * pipeline left behind, such as "tmp.1613509527.pdf.fH3ur". Such a title is no place to cite. Kept identical to
 * readings-mcp's (its src/locators.ts), whose cite_passage copies structuralLocator.
 */
export function isFileNameTitle(title: string): boolean {
  const t = title.trim();
  if (new RegExp(`\\.(${FILE_EXT})$`, "i").test(t)) return true;
  if (/\s/.test(t)) return false;
  return /^~?\$?tmp[._-]/i.test(t) || new RegExp(`\\.(${FILE_EXT})\\.`, "i").test(t);
}

/** A section path's titles, without the invisible break hints EPUB titles carry (see chapterLocator). */
function titlesOf(section: string | null | undefined): string[] {
  return (section ?? "").replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "").split(" › ").map((t) => t.trim()).filter(Boolean);
}

/**
 * A locator as given ("p. 211", "211-212", "Kindle loc. 208", "chap. 7", "sec. 7.2", "sec. Introduction",
 * "para. 12", "§ 4") as the store keeps it: its kind and value.
 */
export function parseLocator(locator: string | null | undefined): { kind: LocatorKind; value: string | null } {
  const l = locator?.trim() || "";
  if (!l) return { kind: "none", value: null };
  const kindle = /^kindle(?:\s+loc(?:ation)?s?\.?)?\s*(.+)$/i.exec(l);
  if (kindle) return { kind: "kindle", value: kindle[1].trim() };
  const chapter = /^(?:chap(?:ter)?|ch)\.?\s+(.+)$/i.exec(l);
  if (chapter) return { kind: "chapter", value: chapter[1].trim() };
  const section = /^(?:sec(?:tion)?\.?|§+)\s*(.+)$/i.exec(l);
  if (section) return { kind: "section", value: section[1].trim() };
  const paragraph = /^(?:para(?:graph)?\.?|¶)\s*(.+)$/i.exec(l);
  if (paragraph) return { kind: "paragraph", value: paragraph[1].trim() };
  return { kind: "page", value: l.replace(/^pp?\.\s*/i, "") };
}

/** A chapter locator for Pandoc: a number as it is, a title in braces so Pandoc takes all of it as the locator. */
export function pandocLocator(text: string): string {
  const place = /^(chap|sec|para)\. (.+)$/.exec(text);
  if (!place || /^(?:\d+(?:\.\d+)*|[IVXLC]+)$/.test(place[2])) return text;
  return `{${place[1]}. ${place[2].replace(/[{}]/g, "")}}`;
}

// --- Concepts ------------------------------------------------------------------------------------

export interface ConceptRow { id: number; scheme: string; slug: string; label: string }

/**
 * A concept by slug ("job-loss"), label ("job loss"), alternative label, or scheme:slug ("human-work:job-loss"),
 * and then by a slug it had before, so links made before a slug change still resolve. A name two schemes have means
 * human-work's concept (pickConcept); scheme:slug names the other.
 */
export function findConcept(db: DB, name: string): ConceptRow {
  const [scheme, slug] = name.includes(":") ? name.split(":", 2) : [null, name];
  const rows = db.prepare(`SELECT c.id, s.slug AS scheme, c.slug, c.label, c.alt_labels, c.former_slugs FROM concepts c JOIN schemes s ON s.id = c.scheme_id
    WHERE (? IS NULL OR s.slug = ?) AND c.status != 'retired'`).all(scheme, scheme) as (ConceptRow & { alt_labels: string; former_slugs: string })[];
  const hit = pickConcept(rows, slug.trim().toLowerCase());
  if (!hit) throw new ToolError(`No concept "${name}". list_concepts shows them.`);
  return { id: hit.id, scheme: hit.scheme, slug: hit.slug, label: hit.label };
}

/** How the store's live concepts resolve tags to their ids (tagResolver); make one for a batch, since it reads them all. */
export function conceptTags(db: DB): (tag: string) => number | null {
  const resolve = tagResolver(db.prepare(`SELECT c.id, s.slug AS scheme, c.slug, c.label, c.alt_labels FROM concepts c JOIN schemes s ON s.id = c.scheme_id
    WHERE c.status != 'retired' ORDER BY c.id`).all() as { id: number; scheme: string; slug: string; label: string; alt_labels: string }[]);
  return (tag) => resolve(tag)?.id ?? null;
}

/** The concept when `exact` is set, plus those reached by following each named relation from it. */
export function withRelations(db: DB, id: number, include: readonly SearchRelation[], exact = true): number[] {
  if (!include.length) return exact ? [id] : [];
  const types = [...new Set(include.map((kind) => RELATION_TYPE[kind]))];
  const edges = db.prepare(`SELECT from_id AS "from", to_id AS "to", type FROM concept_relations WHERE type IN (${types.map(() => "?").join(",")})`).all(...types) as { from: number; to: number; type: string }[];
  return relatedIds(id, edges, include, exact);
}

/** A concept and everything narrower than it, at any depth. */
export function withNarrower(db: DB, id: number): number[] {
  return withRelations(db, id, ["narrower"]);
}

export interface ConceptListing {
  scheme: string; slug: string; label: string; definition: string | null; alt_labels: string[]; status: string; quotes: number;
}

export function listConcepts(db: DB, args: { query?: string; scheme?: string; within?: { scheme: string; slugs: string[] } } = {}): ConceptListing[] {
  const q = args.query ? `%${args.query.toLowerCase()}%` : null;
  const within = args.within ? JSON.stringify(args.within.slugs) : null;
  return (db.prepare(`
    SELECT s.slug AS scheme, c.slug, c.label, c.definition, c.alt_labels, c.status,
      (SELECT COUNT(DISTINCT t.quote_id) FROM quote_tags t JOIN quotes q ON q.id = t.quote_id WHERE t.concept_id = c.id AND q.status != 'unparsed') AS quotes
    FROM concepts c JOIN schemes s ON s.id = c.scheme_id
    WHERE (@scheme IS NULL OR s.slug = @scheme) AND c.status != 'retired'
      AND (@within IS NULL OR (s.slug = @withinScheme AND c.slug IN (SELECT value FROM json_each(@within))))
      AND (@q IS NULL OR lower(c.label) LIKE @q OR lower(c.alt_labels) LIKE @q OR lower(COALESCE(c.definition, '')) LIKE @q)
    ORDER BY c.label`).all({ scheme: args.scheme ?? null, q, within, withinScheme: args.within?.scheme ?? null }) as (Omit<ConceptListing, "alt_labels"> & { alt_labels: string })[])
    .map((c) => ({ ...c, alt_labels: json<string[]>(c.alt_labels, []) }));
}

/**
 * Every concept that isn't retired, with its quote count, and the relations between them: the concept
 * graph in one piece, for the map. `source` is where a concept came from (`drupal:kid:N` for the old
 * site's), which the map uses to place concepts as the old site's layout did. A relation names its ends by
 * slug, within its `scheme`; one between two schemes is left out here, and shown on each concept's own page.
 */
export function conceptGraph(db: DB) {
  const concepts = (db.prepare(`
    SELECT c.slug, s.slug AS scheme, c.label, c.alt_labels, c.status, c.source,
      (SELECT COUNT(DISTINCT t.quote_id) FROM quote_tags t JOIN quotes q ON q.id = t.quote_id WHERE t.concept_id = c.id AND q.status != 'unparsed') AS quotes
    FROM concepts c JOIN schemes s ON s.id = c.scheme_id WHERE c.status != 'retired' ORDER BY s.slug, c.slug`)
    .all() as { slug: string; scheme: string; label: string; alt_labels: string; status: string; source: string | null; quotes: number }[])
    .map((c) => ({ ...c, alt_labels: json<string[]>(c.alt_labels, []) }));
  const relations = db.prepare(`
    SELECT s.slug AS scheme, a.slug AS "from", b.slug AS "to", r.type FROM concept_relations r
    JOIN concepts a ON a.id = r.from_id JOIN concepts b ON b.id = r.to_id AND b.scheme_id = a.scheme_id JOIN schemes s ON s.id = a.scheme_id
    WHERE a.status != 'retired' AND b.status != 'retired' ORDER BY s.slug, a.slug, b.slug, r.type`).all() as { scheme: string; from: string; to: string; type: string }[];
  return { concepts, relations };
}

export function getConcept(db: DB, name: string) {
  const c = findConcept(db, name);
  const row = db.prepare("SELECT definition, alt_labels, close_match, synset, status, source FROM concepts WHERE id = ?").get(c.id) as Record<string, string | null>;
  const relations = db.prepare(`SELECT r.type, s.slug AS scheme, o.slug, o.label FROM concept_relations r JOIN concepts o ON o.id = r.to_id JOIN schemes s ON s.id = o.scheme_id
    WHERE r.from_id = ? ORDER BY r.type, o.label`).all(c.id) as { type: string; scheme: string; slug: string; label: string }[];
  const grouped: Record<string, { scheme: string; slug: string; label: string }[]> = {};
  for (const r of relations) (grouped[RELATION_LABEL[r.type]] ??= []).push({ scheme: r.scheme, slug: r.slug, label: r.label });
  const count = (ids: number[]) => (db.prepare(`SELECT COUNT(DISTINCT t.quote_id) FROM quote_tags t JOIN quotes q ON q.id = t.quote_id
    WHERE q.status != 'unparsed' AND t.concept_id IN (${ids.map(() => "?").join(",")})`).pluck().get(...ids) as number);
  return {
    ...c, definition: row.definition, alt_labels: json<string[]>(row.alt_labels, []), wordnet: row.close_match, synset: readSynset(row.synset), status: row.status, source: row.source,
    relations: grouped, quotes: count([c.id]), quotes_with_narrower: count(withNarrower(db, c.id)),
  };
}

// --- Quotes --------------------------------------------------------------------------------------


export interface SearchArgs {
  query?: string;
  concept?: string;
  /** Include quotes tagged with narrower concepts too (default true). Ignored when `include` is set. */
  narrower?: boolean;
  /** Which relations to follow from the concept. Empty, with exact, means that concept alone. */
  include?: readonly SearchRelation[];
  /** Include quotes tagged with the named concept (default true). */
  exact?: boolean;
  /** Only quotes tagged with one of these concepts: a concept set's, as src/sets.ts works it out. */
  within?: { scheme: string; slugs: string[] };
  tag?: string;
  author?: string;
  work?: string;
  flag?: string;
  status?: "transcribed" | "verified" | "unparsed" | "any";
  kind?: "quote" | "note" | "any";
  /** Only records the public site shows (true) or keeps off it (false), as the quote page's "Public site" row decides (src/selection.ts). */
  public?: boolean;
  /** newest or oldest by number, or the best match first (a query's default; without one, oldest). */
  order?: "newest" | "oldest" | "match";
  limit?: number;
  offset?: number;
}

export function searchQuotes(db: DB, args: SearchArgs) {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  let from = "quotes q";
  let order = "q.id";
  let snippet = "NULL";
  if (args.query?.trim()) {
    from = "quotes_fts f JOIN quotes q ON q.id = f.rowid";
    where.push("quotes_fts MATCH @fts");
    const terms = ftsQuery(args.query);
    if (!terms) throw new ToolError("The query has no words to search for.");
    // Words are looked for in what the quote says (and its comment), not in its tags: the concept and
    // tag filters cover those, and a phrase search must tell a source that uses a term from one tagged with it.
    params.fts = `{text comment} : (${terms})`;
    order = "bm25(quotes_fts)";
    // A note's words are its comment; a quote's snippet comes from what it quotes.
    snippet = "CASE q.kind WHEN 'note' THEN snippet(quotes_fts, 1, '«', '»', '…', 24) ELSE snippet(quotes_fts, 0, '«', '»', '…', 24) END";
  }
  if (args.concept) {
    const c = findConcept(db, args.concept);
    const include = args.include ?? (args.narrower === false ? [] : ["narrower" as const]);
    const ids = withRelations(db, c.id, include, args.exact !== false);
    where.push(ids.length ? `q.id IN (SELECT quote_id FROM quote_tags WHERE concept_id IN (${ids.join(",")}))` : "0");
  }
  if (args.within) {
    where.push(`q.id IN (SELECT t.quote_id FROM quote_tags t JOIN concepts c ON c.id = t.concept_id JOIN schemes s ON s.id = c.scheme_id
      WHERE s.slug = @withinScheme AND c.slug IN (SELECT value FROM json_each(@withinSlugs)))`);
    params.withinScheme = args.within.scheme;
    params.withinSlugs = JSON.stringify(args.within.slugs);
  }
  if (args.tag) {
    where.push("q.id IN (SELECT quote_id FROM quote_tags WHERE tag = @tag COLLATE NOCASE)");
    params.tag = args.tag;
  }
  if (args.author) {
    where.push("(EXISTS (SELECT 1 FROM works w WHERE w.id = q.work_id AND lower(w.authors) LIKE @author) OR lower(COALESCE(q.attribution, '')) LIKE @author OR lower(COALESCE(q.chapter_author, '')) LIKE @author)");
    params.author = `%${args.author.toLowerCase()}%`;
  }
  const keyed = args.work ? worksForKey(db, args.work) : null;
  if (keyed) {
    // A key from holdings-mcp's find_work names its works exactly (worksForKey).
    where.push("q.work_id IN (SELECT value FROM json_each(@workIds))");
    params.workIds = JSON.stringify(keyed);
  } else if (args.work) {
    where.push(`EXISTS (SELECT 1 FROM works w WHERE w.id = q.work_id AND (lower(w.title) LIKE @work OR w.zotero_key = @workExact OR CAST(w.id AS TEXT) = @workExact
      OR EXISTS (SELECT 1 FROM zotero_items z WHERE z.library = w.zotero_library AND z.key = w.zotero_key AND (json_extract(z.data, '$.citationKey') = @workExact OR json_extract(z.data, '$.extra') LIKE @workExtra))))`);
    const asked = citedKey(args.work);
    params.work = `%${asked.toLowerCase()}%`;
    params.workExact = asked;
    params.workExtra = `%Citation Key: ${asked}%`;
  }
  // refers_back isn't kept in quotes.flags: the sentence check finds it (src/selection.ts).
  if (args.flag === REFERS_BACK) where.push(REFERS_BACK_SQL);
  else if (args.flag) {
    where.push("EXISTS (SELECT 1 FROM json_each(q.flags) WHERE value = @flag)");
    params.flag = args.flag;
  }
  if (args.kind && args.kind !== "any") {
    where.push("q.kind = @kind");
    params.kind = args.kind;
  }
  if (args.status && args.status !== "any") {
    where.push("q.status = @status");
    params.status = args.status;
  } else if (!args.status) where.push("q.status != 'unparsed'");
  // The public site's choice, the same SQL the snapshot reads (src/selection.ts).
  if (args.public !== undefined) where.push(`${HELD_SQL} IS ${args.public ? "" : "NOT "}NULL`);

  if (args.order === "newest") order = "q.id DESC";
  else if (args.order === "oldest") order = "q.id";

  const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
  const offset = Math.max(args.offset ?? 0, 0);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = db.prepare(`SELECT COUNT(*) FROM ${from} ${clause}`).pluck().get(params) as number;
  const rows = db.prepare(`SELECT q.*, ${snippet} AS snippet FROM ${from} ${clause} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`).all(params) as Record<string, unknown>[];
  // Which books this search is about, so a list of one book's quotes can offer another quote on it.
  const works = args.work
    ? db.prepare(`SELECT DISTINCT q.work_id FROM ${from} ${clause ? `${clause} AND` : "WHERE"} q.work_id IS NOT NULL`).pluck().all(params) as number[]
    : undefined;
  return { total, offset, limit, quotes: rows.map((r) => present(db, r, r.snippet as string | null)), ...(works ? { works } : {}) };
}

/** A tag's or mark's concept as conceptKey names it, in SQL: c is the concept and s its scheme. */
const CONCEPT_KEY = `CASE WHEN s.slug = '${HOME_SCHEME}' THEN c.slug ELSE s.slug || ':' || c.slug END`;

function tagsOf(db: DB, quoteId: number) {
  return db.prepare(`SELECT t.tag, ${CONCEPT_KEY} AS concept, t.origin FROM quote_tags t LEFT JOIN concepts c ON c.id = t.concept_id LEFT JOIN schemes s ON s.id = c.scheme_id
    WHERE t.quote_id = ? ORDER BY t.tag`)
    .all(quoteId) as { tag: string; concept: string | null; origin: string }[];
}

function present(db: DB, q: Record<string, unknown>, snippet: string | null = null) {
  const note = q.kind === "note";
  return {
    id: q.id as number,
    kind: q.kind as "quote" | "note",
    text: q.text as string,
    ...(note ? { note: (q.comment as string) ?? null } : {}),
    ...(snippet ? { snippet } : {}),
    locator: locatorText(q.locator_kind as string, q.locator as string | null),
    chapter_author: (q.chapter_author as string) ?? null,
    attribution: (q.attribution as string) ?? null,
    work: workSummary(db, q.work_id as number | null),
    tags: tagsOf(db, q.id as number),
    status: q.status as string,
    grade: (q.grade as string) ?? null,
    flags: json<string[]>(q.flags as string, []),
    /** Whether a generative agent saved it (true), a person (false), or nothing says (null): its provenance stamp's. */
    generative: readProvenance(q.provenance)?.generative ?? null,
    /** The number as shown: G874 for a quote a generative agent saved, #827 otherwise. */
    label: quoteLabel(q.id as number, readProvenance(q.provenance)?.generative),
  };
}

export function getQuote(db: DB, id: number) {
  const q = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!q) throw new ToolError(`No quote or note ${id}.`);
  return {
    ...present(db, q),
    comment: (q.comment as string) ?? null,
    source_url: (q.source_url as string) ?? null,
    suspect_words: json<unknown[]>(q.suspects as string, []),
    kwic: db.prepare(`SELECT k.phrase, k.tag, ${CONCEPT_KEY} AS concept FROM quote_kwic k LEFT JOIN concepts c ON c.id = k.concept_id LEFT JOIN schemes s ON s.id = c.scheme_id
      WHERE k.quote_id = ?`).all(id),
    origins: db.prepare("SELECT kind, ref, version, imported_at FROM quote_origins WHERE quote_id = ? ORDER BY kind, ref").all(id),
    edited: Boolean(q.edited),
    created_at: q.created_at, updated_at: q.updated_at,
    provenance: readProvenance(q.provenance),
    /** Whether the public site shows it without a person promoting it, and why (src/selection.ts). */
    public: publicChoice(db, id),
    history: db.prepare("SELECT at, kind, actor, reason FROM history WHERE quote_id = ? ORDER BY id").all(id),
    proposals: (db.prepare("SELECT id FROM proposals WHERE quote_id = ? AND status = 'pending' ORDER BY id").pluck().all(id) as number[]).map((p) => proposal(db, p)),
  };
}

/** The quote with a CSL JSON item for its work and a locator, ready for Pandoc or a reference manager. */
/**
 * The Calibre book a quote was checked against, and where in it, as corpus-mcp's verify answered (kept in the
 * origin of a quote saved by add_quote, or taken from corpus-mcp); null for any other quote. When a quote has several such origins
 * (one add_quote lengthened), the newest one is used.
 */
export function calibreSource(db: DB, id: number): { book: Record<string, unknown>; position: { section: string | null; page_label: string | null; file_page: number | null } | null } | null {
  const raw = db.prepare(`SELECT raw FROM quote_origins WHERE quote_id = ? AND kind IN ('agent', 'corpus')
    AND json_extract(raw, '$.book') IS NOT NULL ORDER BY imported_at DESC, rowid DESC LIMIT 1`).pluck().get(id) as string | undefined;
  if (!raw) return null;
  const r = JSON.parse(raw) as { book: Record<string, unknown>; position?: { section: string | null; page_label: string | null; file_page?: number | null } };
  if (!r.position) return { book: r.book, position: null };
  // Where the passage starts and the section it's in are the newest anchor's, as followAnchors keeps it: corpus-mcp
  // re-anchors when it reads a book better (a section corrected), and the position saved with the quote stays as it was.
  const a = currentAnchor(db, id);
  const file_page = typeof a?.start_page === "number" ? a.start_page + 1 : (r.position.file_page ?? null);
  return { book: r.book, position: { section: a?.section !== undefined ? a.section : r.position.section, page_label: r.position.page_label, file_page } };
}

/** The newest anchor kept with a quote's origins (followAnchors updates it from corpus-mcp's changes), or null. */
export function currentAnchor(db: DB, id: number): { start_page?: number; section?: string | null; [field: string]: unknown } | null {
  const raw = db.prepare(`SELECT json_extract(raw, '$.anchor') FROM quote_origins WHERE quote_id = ? AND kind IN ('agent', 'corpus')
    AND json_extract(raw, '$.anchor') IS NOT NULL ORDER BY imported_at DESC, rowid DESC LIMIT 1`).pluck().get(id) as string | undefined;
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

/** The Calibre book a work came from, by the UUID add_quote filed it under: corpus-mcp's record, newest first. */
export function calibreBookOf(db: DB, workId: number, quoteId?: number): { calibre_uuid: string; book: Record<string, unknown> | null } | null {
  const uuid = db.prepare("SELECT ref FROM work_origins WHERE kind = 'calibre' AND work_id = ? LIMIT 1").pluck().get(workId) as string | undefined;
  if (!uuid) return null;
  const kept = db.prepare("SELECT data FROM calibre_books WHERE calibre_uuid = ?").pluck().get(uuid) as string | undefined;
  if (kept) return { calibre_uuid: uuid, book: JSON.parse(kept) as Record<string, unknown> };
  // Before the import has fetched the feed: the book as corpus-mcp named it when this quote was checked.
  const saved = quoteId === undefined ? null : calibreSource(db, quoteId)?.book ?? null;
  return { calibre_uuid: uuid, book: saved && String(saved.calibre_uuid).toLowerCase() === uuid.toLowerCase() ? saved : null };
}

/** The reading a work not in Zotero was made for (src/capture.ts), as readings-mcp's items feed last listed it. */
function readingOf(db: DB, workId: number): { key: string; citekey: string | null; citekey_source: string | null; csl: Record<string, unknown> | null } | null {
  // The UUID readings-mcp lists now, before one it has since merged into it.
  const uuid = db.prepare(`SELECT o.ref FROM work_origins o WHERE o.kind = 'reading' AND o.work_id = ?
    ORDER BY EXISTS (SELECT 1 FROM reading_items r WHERE r.reading_uuid = o.ref) DESC, EXISTS (SELECT 1 FROM reading_csl c WHERE c.reading_uuid = o.ref) DESC, o.rowid LIMIT 1`)
    .pluck().get(workId) as string | undefined;
  if (!uuid) return null;
  const kept = db.prepare("SELECT data FROM reading_items WHERE reading_uuid = ?").pluck().get(uuid) as string | undefined;
  const item = kept ? (JSON.parse(kept) as { citekey?: string | null; citekey_source?: string | null }) : {};
  const cslKept = db.prepare("SELECT data FROM reading_csl WHERE reading_uuid = ?").pluck().get(uuid) as string | undefined;
  const csl = cslKept ? (JSON.parse(cslKept) as { citekey?: string | null; citekey_source?: string | null; item?: Record<string, unknown> }) : null;
  // The items feed is copied at each import, the CSL item at a save too: the feed's citekey first, as the newer at an import.
  const named = item.citekey ? item : csl ?? {};
  return { key: `reading:${uuid.toLowerCase()}`, citekey: named.citekey ?? null, citekey_source: named.citekey_source ?? null,
    csl: csl?.item && typeof csl.item === "object" ? csl.item : null };
}

/** The citekey readings-mcp has for a reading: pinned there, or a Zotero match's; else the one it proposes. */
function readingCitekey(reading: { citekey: string | null; citekey_source: string | null } | null): { key: string; proposed: boolean } | null {
  const key = reading?.citekey?.trim();
  return key ? { key, proposed: reading!.citekey_source === "proposed" } : null;
}

/** The citekey corpus-mcp has for a Calibre book: Calibre's, one pinned there, or a Zotero match's; else the one it proposes. */
function calibreCitekey(book: Record<string, unknown> | null): { key: string; proposed: boolean } | null {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const key = str(book?.citekey);
  if (key) return { key, proposed: false };
  const proposed = str(book?.proposed_citekey);
  return proposed ? { key: proposed, proposed: true } : null;
}

/**
 * A Calibre author ("Stuart Russell", "Ursula K. Le Guin") as CSL: the last word is the family name, with a
 * lower-case particle or a known prefix before it ("van", "de", "Le"). A name already "Family, Given" splits at the comma.
 */
export function calibreAuthor(name: string): Record<string, string> {
  const n = name.trim();
  if (n.includes(",")) {
    const [family, given] = n.split(/,\s*/, 2);
    return given ? { family, given } : { literal: n };
  }
  const words = n.split(/\s+/);
  if (words.length < 2) return { literal: n };
  let at = words.length - 1;
  while (at > 1 && /^(?:van|von|der|den|de|du|da|di|del|della|des|la|le|st\.?|ter|ten)$/i.test(words[at - 1])) at--;
  return { family: words.slice(at).join(" "), given: words.slice(0, at).join(" ") };
}

export function citeQuote(db: DB, id: number) {
  const q = getQuote(db, id);
  const row = db.prepare("SELECT w.* FROM works w JOIN quotes q ON q.work_id = w.id WHERE q.id = ?").get(id) as Record<string, unknown> | undefined;
  const warnings: string[] = [];
  let csl: Record<string, unknown> | null = null;
  let citekey: string | null = null;
  const z = row ? zoteroData(db, row.zotero_library as string, row.zotero_key as string) : null;
  let itemTypeOverride: string | undefined;
  const itemType = () => itemTypeOverride ?? ((z?.data.itemType ?? (typeof row?.item_type === "string" ? row.item_type : null)) || null);
  if (row && z) {
    csl = zoteroToCsl(row.zotero_key as string, z.data);
    citekey = z.citekey;
    if (!citekey) warnings.push("The Zotero item has no Better BibTeX citekey yet; the CSL id is its item key.");
  }
  const pandocAt = q.locator ? `, ${pandocLocator(q.locator)}` : "";
  // Several editions in Zotero: offer each, so a citation can name the one the page belongs to.
  const editions = row && !z && row.match === "ambiguous"
    ? json<string[]>(row.candidates as string, []).map((key) => {
      const c = zoteroData(db, firstLibrary(db), key);
      if (!c) return null;
      const year = (c.data.date ?? "").match(/\d{4}/)?.[0] ?? null;
      return { zotero_key: key, year, title: c.data.title ?? null, citekey: c.citekey, csl: zoteroToCsl(key, c.data),
        pandoc: c.citekey ? `[@${c.citekey}${pandocAt}]` : null };
    }).filter((e) => e !== null)
    : null;
  if (row && !z) {
    // Only works imported from the old site have its record; a work add_quote made has Calibre's or the store's.
    const legacy = db.prepare("SELECT 1 FROM work_origins WHERE kind = 'drupal' AND work_id = ? LIMIT 1").pluck().get(row.id) !== undefined;
    const calibre = calibreBookOf(db, row.id as number, id);
    const reading = calibre ? null : readingOf(db, row.id as number);
    const key = calibre ? calibreCitekey(calibre.book ?? null) : readingCitekey(reading);
    const authors = json<string[]>(row.authors as string, []);
    // A reading's work is cited by readings-mcp's CSL item (journal, pages, URL), under the citekey it has now.
    if (reading?.csl) {
      csl = { ...reading.csl, id: key?.key ?? reading.csl.id ?? `work-${row.id}` };
      if (!z) itemTypeOverride = zoteroItemType(typeof reading.csl.type === "string" ? reading.csl.type : null);
    } else csl = {
      id: key?.key ?? `work-${row.id}`, type: cslType(typeof row.item_type === "string" ? row.item_type : null), title: row.title,
      author: authors.map((a) => {
        if (calibre || reading) return calibreAuthor(a);
        const [family, given] = a.split(/,\s*/, 2);
        return given ? { family, given } : { literal: a };
      }),
      ...(row.year ? { issued: { "date-parts": [[Number(row.year)]] } } : {}), ...(row.isbn ? { ISBN: row.isbn } : {}),
    };
    citekey = key?.key ?? null;
    const record = legacy ? "the old site's record" : calibre ? "the Calibre book's metadata" : reading ? "the reading's metadata" : "this store's record of the work";
    const file = calibre ? ` corpus-mcp's cite_passage (book ${String(calibre.book?.book_id ?? calibre.calibre_uuid)}) has the data to file it with.`
      : reading ? ` readings-mcp's cite_passage (${reading.key}) has the data to file it with.` : "";
    if (row.match === "ambiguous") {
      warnings.push(`Several Zotero items could be this work (different editions); \`editions\` has each one's citekey and CSL. Cite the edition the page number belongs to; csl here is ${record}.`);
    } else if (reading && key && !key.proposed) {
      warnings.push(`This work isn't filed in Zotero yet. The citekey is the one readings-mcp has for the reading, and csl is ${record}, until the work is filed.${file}`);
    } else if (reading && key) {
      warnings.push(`This work isn't filed in Zotero yet. The citekey is the one readings-mcp proposes for the reading, which it gets when filed; until then it won't be in your bibliography. csl is ${record}.${file}`);
    } else if (key && !key.proposed) {
      warnings.push(`This work isn't filed in Zotero yet. The citekey is the one corpus-mcp has for its Calibre book, and csl is ${record}, until the work is filed.${file}`);
    } else if (key) {
      warnings.push(`This work isn't filed in Zotero yet. The citekey is the one corpus-mcp proposes for its Calibre book, which it gets when filed with cite_passage's BibTeX entry; until then it won't be in your bibliography. csl is ${record}.${file}`);
    } else {
      warnings.push(`This work isn't filed in Zotero yet and has no citekey, so there's no Pandoc citation; csl is ${record} until it's filed.${file}`);
    }
  } else if (!row) {
    warnings.push(q.attribution ? `No work to cite; the quote is attributed to ${q.attribution}.` : "No work to cite.");
  }
  if (q.kind === "note") warnings.push("This is a note (your own words), not a quote: there's no quoted text to cite, only the work and the place.");
  else if (!q.locator && q.flags.includes("unpaginated")) warnings.push("This edition has no printed page numbers or chapter outline; cite the work without a page.");
  else if (!q.locator) warnings.push("The quote has no page or location.");
  if (q.status === "unparsed") warnings.push("This quote hasn't been split from its note yet; check its text before using it.");
  if (q.flags.includes("anchor_lost")) {
    // A reading's anchor names its reading (readings-mcp); a paper's its Zotero item (papers-mcp); any other is a Calibre book's (corpus-mcp).
    const lost = currentAnchor(db, id);
    warnings.push(typeof lost?.reading_uuid === "string"
      ? "The reading's file has changed and readings-mcp no longer finds these words in it. The quote was checked when saved; check it against the reading as it is now before quoting."
      : lost?.zotero
      ? "The paper's PDF has changed and papers-mcp no longer finds these words in it. The quote was checked when saved; check it against the current PDF before quoting."
      : "The Calibre book's file has changed and corpus-mcp no longer finds these words in it. The quote was checked when saved; check it against the current edition before quoting.");
  }
  if (q.flags.includes("unverified_page")) {
    warnings.push(/^pp?\. /.test(q.locator ?? "")
      ? "This PDF's printed page numbering hasn't been verified; cited using the page that was supplied (check with render_page and pin_page_labels, or mark it unpaginated)."
      : "This PDF's printed page numbering hasn't been verified; cited by chapter/section (check a page with render_page and pin_page_labels, or mark it unpaginated).");
  }
  if (q.flags.includes("page_disagrees")) warnings.push("The page given when this quote was saved disagrees with the source's page numbering; check the page before citing it (see the quote's history).");
  if (q.flags.includes("ocr_suspect")) warnings.push("Some words may be OCR errors; check them against the book (see suspect_words in get_quote).");
  const kindle = q.locator?.startsWith("Kindle");
  const place = /^(chap|sec|para)\. (.+)$/.exec(q.locator ?? "");
  const locator = !q.locator || kindle ? null
    : place ? { label: ({ chap: "chapter", sec: "section", para: "paragraph" } as const)[place[1] as "chap" | "sec" | "para"], locator: place[2] }
    : { label: "page", locator: q.locator.replace(/^pp?\. /, "") };
  const pandoc = citekey ? `[@${citekey}${pandocAt}]` : null;
  // Extraction owns paragraph structure; preserve the stored wording and intentional breaks.
  const source = q.status === "verified" ? calibreSource(db, id) : null;
  return {
    kind: q.kind, quote: q.kind === "note" ? null : q.text,
    ...(source ? { book: source.book, position: source.position } : {}), ...(q.kind === "note" ? { note: q.note } : {}), locator, locator_text: q.locator, chapter_author: q.chapter_author, item_type: itemType(), csl, citekey, pandoc, ...(editions ? { editions } : {}),
    ...(q.chapter_author ? { note: `The passage is by ${q.chapter_author}, in an edited volume; cite the chapter if your style needs it.` } : {}),
    warnings,
  };
}

// --- Proposals -----------------------------------------------------------------------------------

/** The fields a proposal can change (src/edits.ts makes and applies them). */
export type ProposalFields = { text?: string; locator?: string | null; chapter_author?: string | null };
type Fields = ProposalFields;

export interface Proposal {
  id: number; quote_id: number; change: Fields; before: Fields; rationale: string; evidence: string | null; proposer: string;
  status: "pending" | "accepted" | "rejected"; reviewer: string | null; review_note: string | null; created_at: string; reviewed_at: string | null;
  /** The proposed fields as the quote has them now; stale when one differs from before, so accepting it would be refused. */
  current: Fields; stale: boolean;
}

export function proposal(db: DB, id: number): Proposal {
  const p = db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as (Omit<Proposal, "change" | "before" | "current" | "stale"> & { change: string; before: string }) | undefined;
  if (!p) throw new ToolError(`No proposal ${id}.`);
  const before = JSON.parse(p.before) as Fields;
  const q = db.prepare("SELECT text, locator_kind, locator, chapter_author FROM quotes WHERE id = ?").get(p.quote_id) as { text: string; locator_kind: string; locator: string | null; chapter_author: string | null };
  const all: Required<Fields> = { text: q.text, locator: locatorText(q.locator_kind, q.locator), chapter_author: q.chapter_author ?? null };
  const current = Object.fromEntries(Object.keys(before).map((k) => [k, all[k as keyof Fields]])) as Fields;
  const stale = Object.keys(before).some((k) => current[k as keyof Fields] !== before[k as keyof Fields]);
  return { ...p, change: JSON.parse(p.change) as Fields, before, current, stale };
}

/** Pending proposals (or those with another status), newest last, each with its quote's current text and work. */
export function listProposals(db: DB, args: { status?: "pending" | "accepted" | "rejected"; quote?: number; limit?: number; offset?: number } = {}) {
  const status = args.status ?? "pending";
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
  const offset = Math.max(args.offset ?? 0, 0);
  const where = `p.status = @status${args.quote ? " AND p.quote_id = @quote" : ""}`;
  const total = db.prepare(`SELECT COUNT(*) FROM proposals p WHERE ${where}`).pluck().get({ status, quote: args.quote }) as number;
  const ids = db.prepare(`SELECT p.id FROM proposals p WHERE ${where} ORDER BY p.id LIMIT @limit OFFSET @offset`).pluck().all({ status, quote: args.quote, limit, offset }) as number[];
  const proposals = ids.map((id) => {
    const p = proposal(db, id);
    const q = db.prepare("SELECT q.text, q.status, w.title FROM quotes q LEFT JOIN works w ON w.id = q.work_id WHERE q.id = ?").get(p.quote_id) as { text: string; status: string; title: string | null };
    return { ...p, quote: { id: p.quote_id, text: q.text, status: q.status, work: q.title } };
  });
  return { status, total, offset, limit, proposals };
}

// --- Worklists -----------------------------------------------------------------------------------

export const QUEUES = ["unparsed", "ambiguous_works", "unmatched_works", "unresolved_tags", "no_locator", "ocr_suspect", "unbalanced_quotes", "commentary_mixed", "chapter_author", "kindle_locator", "title_tag_only", "compound_tag", "anchor_lost", "anchor_missing", "unverified_page", "page_disagrees", "unpaginated", "refers_back", "proposals"] as const;
export type Queue = (typeof QUEUES)[number];
/** The worklist of quotes whose first word may point back to words before them (src/selection.ts): the admin's alone. */
export const REFERS_BACK = "refers_back";

/**
 * A tag that names no concept and could be one. Not a label, whose prefix isn't a scheme here (project:on-curiosity,
 * test:standalone-article): that files a quote, and says nothing about its ideas. Nor private, which keeps a record
 * off the public site (src/selection.ts).
 */
const STRAY_TAG_SQL = `concept_id IS NULL AND lower(tag) != 'private' AND NOT (instr(tag, ':') > 1 AND substr(tag, instr(tag, ':') + 1, 1) NOT IN ('', ' ')
  AND substr(tag, 1, instr(tag, ':') - 1) NOT GLOB '*[^A-Za-z0-9-]*' AND lower(substr(tag, 1, instr(tag, ':') - 1)) NOT IN (SELECT slug FROM schemes))`;

export function worklist(db: DB, queue: Queue, args: { work?: string; limit?: number; offset?: number } = {}) {
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
  const offset = Math.max(args.offset ?? 0, 0);
  if (queue === "ambiguous_works" || queue === "unmatched_works") {
    const match = queue === "ambiguous_works" ? "ambiguous" : "unmatched";
    const total = db.prepare("SELECT COUNT(*) FROM works w WHERE match = ? AND EXISTS (SELECT 1 FROM quotes WHERE work_id = w.id)").pluck().get(match) as number;
    const works = (db.prepare(`SELECT w.*, (SELECT COUNT(*) FROM quotes WHERE work_id = w.id) AS quotes,
      (SELECT ref FROM work_origins WHERE work_id = w.id AND kind = 'drupal') AS drupal_nid
      FROM works w WHERE match = ? AND EXISTS (SELECT 1 FROM quotes WHERE work_id = w.id) ORDER BY quotes DESC, title LIMIT ? OFFSET ?`)
      .all(match, limit, offset) as Record<string, unknown>[]).map((w) => ({
      id: w.id, title: w.title, authors: json(w.authors as string, []), year: w.year, isbn: w.isbn, quotes: w.quotes, drupal_nid: w.drupal_nid,
      candidates: json<string[]>(w.candidates as string, []).map((key) => {
        const z = zoteroData(db, process.env.QUOTE_ZOTERO_LIBRARY ?? null, key) ?? zoteroData(db, firstLibrary(db), key);
        return { key, title: z?.data.title ?? null, date: z?.data.date ?? null, citekey: z?.citekey ?? null };
      }),
    }));
    return { queue, total, offset, limit, works };
  }
  if (queue === "proposals") return { queue, ...listProposals(db, { limit, offset }) };
  if (queue === "unresolved_tags") {
    const tags = db.prepare(`SELECT tag, COUNT(*) AS quotes, group_concat(quote_id) AS quote_ids FROM quote_tags WHERE ${STRAY_TAG_SQL} GROUP BY tag COLLATE NOCASE ORDER BY quotes DESC, tag`).all() as Record<string, unknown>[];
    return { queue, total: tags.length, offset: 0, limit: tags.length, tags: tags.map((t) => ({ ...t, quote_ids: String(t.quote_ids).split(",").map(Number) })) };
  }
  const status = queue === "unparsed" ? "unparsed" : "any";
  return { queue, ...searchQuotes(db, { status, flag: queue === "unparsed" ? undefined : queue, work: args.work, limit, offset }) };
}

export function firstLibrary(db: DB): string | null {
  return (db.prepare("SELECT zotero_library FROM works WHERE zotero_library IS NOT NULL GROUP BY zotero_library ORDER BY COUNT(*) DESC LIMIT 1").pluck().get() as string) ?? null;
}

export function overview(db: DB) {
  const one = (sql: string) => db.prepare(sql).pluck().get() as number;
  const queues: Record<string, number> = {};
  for (const q of QUEUES) {
    if (q === "unparsed") queues[q] = one("SELECT COUNT(*) FROM quotes WHERE status = 'unparsed'");
    else if (q === "ambiguous_works" || q === "unmatched_works") queues[q] = one(`SELECT COUNT(*) FROM works w WHERE match = '${q === "ambiguous_works" ? "ambiguous" : "unmatched"}' AND EXISTS (SELECT 1 FROM quotes WHERE work_id = w.id)`);
    else if (q === "unresolved_tags") queues[q] = one(`SELECT COUNT(DISTINCT lower(tag)) FROM quote_tags WHERE ${STRAY_TAG_SQL}`);
    else if (q === "proposals") queues[q] = one("SELECT COUNT(*) FROM proposals WHERE status = 'pending'");
    else if (q === REFERS_BACK) queues[q] = one(`SELECT COUNT(*) FROM quotes q WHERE ${REFERS_BACK_SQL}`);
    else queues[q] = one(`SELECT COUNT(*) FROM quotes q WHERE EXISTS (SELECT 1 FROM json_each(q.flags) WHERE value = '${q}')`);
  }
  return {
    quotes: one("SELECT COUNT(*) FROM quotes WHERE status != 'unparsed' AND kind = 'quote'"),
    notes: one("SELECT COUNT(*) FROM quotes WHERE kind = 'note'"),
    works: one("SELECT COUNT(DISTINCT work_id) FROM quotes WHERE work_id IS NOT NULL"),
    concepts: one("SELECT COUNT(*) FROM concepts WHERE status != 'retired'"),
    schemes: db.prepare("SELECT slug, label FROM schemes ORDER BY slug").all(),
    last_import: db.prepare("SELECT MAX(imported_at) FROM quote_origins").pluck().get(),
    queues,
  };
}
