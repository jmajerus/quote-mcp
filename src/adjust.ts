import { randomUUID } from "node:crypto";
import { type CorpusClient, MAX_QUOTE, PLACE_FLAGS, addsMarks, anchorBook, anchorLocator, checkedHow, commentOf, keepCalibreBook, originRaw, placeFlags, planQuote, postAnchor, sameWords, sourceOf } from "./capture.js";
import { ToolError } from "./common.js";
import { type DB, now } from "./db.js";
import { applyFields } from "./edits.js";
import { gradeOfFlags } from "./parse.js";
import { type PapersClient, anchorService } from "./papers.js";
import type { ReadingsClient } from "./readings.js";
import { chapterLocator, currentAnchor, getQuote, locatorText } from "./queries.js";
import { lettersOf } from "./text.js";

/**
 * Moving the ends of a saved quote, as a person does by dragging its highlight's handles in a Reader (corpus-mcp's,
 * papers-mcp's, and readings-mcp's, through POST /api/corpus/quotes/<id>/adjust, /api/papers/…, and /api/readings/…). The new words are checked against the
 * book or paper as any add_quote's are, and the quote takes them, their place, and their anchor; its number, tags,
 * comment, and promotion stay, and its history keeps the words it had. A person's alone to do, and for any quote,
 * whoever saved it: an agent only lengthens one it saved (add_quote's extends). Moving the ends marks the quote edited,
 * so an agent no longer lengthens it, and an import no longer rewrites it.
 */

/** A passage's ends as a Reader counts them: pages from 1, and offsets into the stored page text. */
export interface Ends { start_page: number; start_offset: number; end_page: number; end_offset: number }

export interface AdjustArgs {
  id: number;
  /** The words between the quote's new ends. */
  text: string;
  /** The words the Reader highlighted before its ends moved: the quote is left alone when they're no longer its own. */
  was: string;
  /** Where the new ends are, so words that also occur elsewhere on the page aren't taken from there. */
  at?: Ends;
  /** Makes a retry return what the first call saved. */
  request_id?: string;
}

export interface AdjustOptions { corpus: CorpusClient | null; papers?: PapersClient | null; readings?: ReadingsClient | null; actor: string }

/**
 * Why a quote's ends can't be moved, as words after "because"; null when they can. `raw` is the origin that keeps its
 * newest anchor. Words or marks added by hand ([brackets], *emphasis*, an ellipsis) would be lost, so they're kept.
 */
export function whyFixed(q: { kind: string; status: string; text: string; flags: string[] }, raw: string | null): string | null {
  if (q.kind !== "quote") return "it's a note";
  const { anchor, restored } = (raw ? JSON.parse(raw) : {}) as { anchor?: { text?: unknown; reading?: unknown }; restored?: { text?: unknown } };
  if (q.status !== "verified" || typeof anchor?.text !== "string") return "it wasn't checked against its book or paper";
  if (q.flags.includes("anchor_lost")) return "its words weren't found in the book or paper as it is now";
  const source = [anchor.text, anchor.reading, restored?.text].filter((t): t is string => typeof t === "string");
  return source.some((t) => !addsMarks(q.text, t)) ? null : "its words differ from the book or paper's (marks added by hand, say), and moving the ends would lose that";
}

interface Row { kind: string; status: string; text: string; flags: string; work_id: number; locator_kind: string; locator: string | null; comment: string | null; raw: string | null }

const rowOf = (db: DB, id: number) => db.prepare(`SELECT q.*, (SELECT o.raw FROM quote_origins o WHERE o.quote_id = q.id AND o.kind IN ('agent', 'corpus')
    AND json_extract(o.raw, '$.anchor') IS NOT NULL ORDER BY o.imported_at DESC, o.rowid DESC LIMIT 1) AS raw
  FROM quotes q WHERE q.id = ?`).get(id) as (Row & Record<string, unknown>) | undefined;

/**
 * A Reader's words, which are the stored text, with the letters a PDF's text lost to ligatures put back as the quote
 * already has them ("Te" stored, "The" in the quote), so moving an end doesn't undo that; the check confirms them.
 */
export function withReading(text: string, stored: string, reading: string): string {
  const [from, to] = [stored.trim().split(/\s+/), reading.trim().split(/\s+/)];
  if (from.length !== to.length) return text;
  const fixed = new Map(from.map((w, i) => [w, to[i]]));
  return text.replace(/\S+/g, (w) => fixed.get(w) ?? w);
}

/** Whether two passages share any text. An end is compared by its page, then its offset there. */
function overlap(a: Ends, b: Ends): boolean {
  const before = (p1: number, o1: number, p2: number, o2: number) => p1 < p2 || (p1 === p2 && o1 < o2);
  return before(a.start_page, a.start_offset, b.end_page, b.end_offset) && before(b.start_page, b.start_offset, a.end_page, a.end_offset);
}

export async function adjustQuote(db: DB, args: AdjustArgs, o: AdjustOptions): Promise<Record<string, unknown>> {
  const { id } = args;
  const refuse: (why: string, error: string) => never = (why, error) => { throw new ToolError(`${why} Quote ${id} is unchanged.`, { error }); };
  const text = args.text.trim();
  if (!text) refuse("The quote would have no words.", "bad-request");
  if (text.length > MAX_QUOTE) refuse(`That is ${text.length} characters; the limit is ${MAX_QUOTE}.`, "too-long");
  const requestId = args.request_id?.trim() || randomUUID();
  const earlier = db.prepare("SELECT quote_id FROM quote_origins WHERE kind = 'agent' AND ref = ?").pluck().get(requestId) as number | undefined;
  if (earlier !== undefined && earlier !== id) refuse(`This request_id was used for quote ${earlier}.`, "bad-request");
  if (earlier !== undefined) return { saved: false, reason: "This request_id already moved this quote's ends.", ...sourceOf(db, id), quote: getQuote(db, id) };

  const q = rowOf(db, id);
  if (!q) throw new ToolError(`There's no quote ${id}.`, { error: "no-quote" });
  const fixed = whyFixed({ ...q, flags: JSON.parse(q.flags) as string[] }, q.raw);
  if (fixed) refuse(`The ends of quote ${id} can't be moved, because ${fixed}.`, "not-adjustable");
  const old = currentAnchor(db, id)!;
  const changed: () => never = () => refuse(`Quote ${id} changed after this page was loaded. Reload the page and try again.`, "changed");
  if (lettersOf(args.was) !== lettersOf(old.text as string)) changed();

  const service = anchorService(old);
  const source = service === "papers" ? o.papers : service === "readings" ? o.readings : o.corpus;
  if (!source) {
    throw new ToolError(`${service}-mcp is off here, so the new words can't be checked. Quote ${id} is unchanged.`,
      { error: service === "papers" ? "papers-off" : service === "readings" ? "readings-off" : "corpus-unavailable" });
  }
  const plan = await planQuote(db, { work: () => q.work_id, book: anchorBook(old), label: `quote ${id}` }, withReading(text, old.text as string, q.text),
    { label: undefined, hint: args.at?.start_page ?? (typeof old.start_page === "number" ? old.start_page + 1 : undefined), checkLabel: false, checkFile: false }, source);
  const anchor = plan.anchor;
  if (plan.status !== "verified" || !anchor) return refuse(`The new words couldn't be checked against the book or paper (${plan.note.replace(/\.$/, "")}).`, "not-adjustable");
  if (service === "papers" && anchor.attachment !== old.attachment) refuse("The new words were found in another of the paper's PDFs.", "elsewhere");
  if (service === "readings" && anchor.reading_uuid !== old.reading_uuid) refuse("The new words were found in another reading.", "elsewhere");
  const found = { start_page: Number(anchor.start_page) + 1, start_offset: anchor.start_offset, end_page: Number(anchor.end_page) + 1, end_offset: anchor.end_offset } as Ends;
  if (args.at && !overlap(args.at, found)) {
    refuse("These words also appear somewhere else nearby, and the check found them there. Move either end by a few words, and save again.", "elsewhere");
  }
  const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
  if (same(plan.text, q.text)) return { saved: false, reason: `Quote ${id} already has these words.`, ...sourceOf(db, id), quote: getQuote(db, id) };

  const stamp = now();
  db.transaction(() => {
    // It may have been edited, lengthened, or moved to another work while the words were being checked.
    const cur = rowOf(db, id);
    if (!cur || cur.text !== q.text) return changed();
    if (plan.work !== cur.work_id) refuse(`The new words were found in another work than quote ${id}'s.`, "not-adjustable");
    const other = sameWords(db, cur.work_id, plan.text, id);
    if (other !== undefined) refuse(`Quote ${other} already has these words.`, "duplicate");

    const flags = (JSON.parse(cur.flags) as string[]).filter((f) => f !== "anchor_missing");
    db.prepare("UPDATE quotes SET flags = ? WHERE id = ?").run(JSON.stringify([...flags, "anchor_missing"]), id);
    db.prepare("INSERT INTO quote_origins (kind, ref, quote_id, version, raw, imported_at) VALUES ('agent', ?, ?, NULL, ?, ?)")
      .run(requestId, id, originRaw({ work: anchorBook(old), text: args.text, file_page: found.start_page }, plan, requestId), stamp);
    if (plan.book) keepCalibreBook(db, plan.book, stamp);
    // The page or chapter follows the new place, unless a person had set another; so does the section line in the comment.
    const place = locatorText(cur.locator_kind, cur.locator);
    const locator = cur.locator === null || followsAnchor(cur, old) ? locatorText(plan.locator ? plan.locatorKind : "none", plan.locator) : place;
    const own = /^Section: [^\n]*(?:\n\n)?([\s\S]*)$/.exec(cur.comment ?? "");
    const comment = own ? commentOf(plan, own[1]) : cur.comment;
    applyFields(db, rowOf(db, id)!, { text: plan.text, ...(locator !== place ? { locator } : {}), ...(comment !== cur.comment ? { comment } : {}) }, o.actor, stamp);
    // A place that follows the anchor takes the flags the new place sets (unverified_page, unpaginated, …).
    if (locator !== place) {
      const now_ = JSON.parse(rowOf(db, id)!.flags) as string[];
      const flags = [...new Set([...now_.filter((f) => !PLACE_FLAGS.includes(f)), ...placeFlags(plan)])];
      db.prepare("UPDATE quotes SET flags = ?, grade = CASE WHEN status = 'unparsed' THEN grade ELSE ? END WHERE id = ?").run(JSON.stringify(flags), gradeOfFlags(flags), id);
    }
    db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'adjusted', ?, ?, ?, ?)")
      .run(id, stamp, cur.text, plan.text, o.actor, `Its ends moved in the Reader, ${checkedHow(plan)}${locator !== place ? `; ${place ?? "no page"} is now ${locator ?? "no page"}` : ""}`);
  })();

  const warnings: string[] = [];
  const anchored = await postAnchor(db, source, id, anchor, found.start_page);
  if (!anchored) warnings.push(`${source.name ?? "corpus-mcp"} didn't store the new place; the quote is flagged anchor_missing and the next import posts it again.`);
  return { saved: true, adjusted: id, anchored, warnings, ...sourceOf(db, id), quote: getQuote(db, id) };
}

/**
 * Whether the quote's place is the one its anchor gives, rather than one a person set: its printed page, or its
 * chapter or section (src/capture.ts anchorLocator), or a chapter as quote-mcp gave it before section locators.
 */
function followsAnchor(q: Row, anchor: Record<string, unknown>): boolean {
  if (q.locator_kind === "chapter" && q.locator === chapterLocator(anchor.section as string | null | undefined)) return true;
  const given = anchorLocator(anchor);
  return given.value !== null && q.locator_kind === given.kind && q.locator?.replace(/-/g, "–") === given.value.replace(/-/g, "–");
}
