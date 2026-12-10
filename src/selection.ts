import type { DB } from "./db.js";
import { now } from "./db.js";
import { ToolError } from "./common.js";

/**
 * Which records the public site shows without a person choosing them (docs/public-site.md, "Chosen by a person").
 *
 * A quote saved because a piece cites it is a citation; one the owner chose to keep is a collected passage. The
 * store can't read purpose, but it knows who saved a quote (its provenance stamp) and whether the words are a
 * whole sentence. So, unless a person has promoted it:
 *
 *   - a record a generative agent saved (generative: true) isn't public: choosing what the collection shows is the
 *     owner's judgement, not an agent's;
 *   - a quote that is part of a sentence isn't public unless a person saved it (generative: false), since saving it
 *     by hand was the choice. Where nothing says who saved it (a Zotero note), it's left out.
 *
 * And a record tagged `private` is never public, promoted or not: the tag is the owner's own word on it.
 *
 * Promoting is a person's act, from the admin pages or the CLI, never an MCP tool. It is kept in the quote's
 * history ('promoted', and 'unpromoted' to take it back), so who chose it and when stays on the record. Nothing is
 * deleted: a hidden quote keeps its id, its citation, and every marker that names it.
 */

/** The book text kept with a verified quote's anchor: what comes just before and after the words. */
interface Context { prefix?: unknown; suffix?: unknown }

export interface SentenceBounds {
  /** The words begin where a sentence begins. */
  starts: boolean;
  /** The words end where a sentence ends. */
  ends: boolean;
  /** source: from the book text around a verified quote; shape: from the words alone (a paper book's quote). */
  judged_by: "source" | "shape";
}

const OPENERS = `\\s"'“‘(\\[*_`;
const CLOSERS = `"'”’)\\]*_`;
const ELLIPSIS = new RegExp(`^[${OPENERS}]*(\\.\\.\\.|…)`, "u");
const SHAPE_START = new RegExp(`^[${OPENERS}]*[\\p{Lu}\\p{N}]`, "u");
const SHAPE_END = new RegExp(`[.!?…][${CLOSERS}]*\\s*$`, "u");
/** Before the words: the end of a sentence (its stop, and any closing quote or bracket), or a line break. */
const ENDED_BEFORE = new RegExp(`[.!?…][${CLOSERS}]*\\s*$`, "u");
const BREAK_BEFORE = /\n\s*$/;
/** After words with no stop of their own: the sentence's stop, the only thing left out. */
const STOP_AFTER = new RegExp(`^[${CLOSERS}]*[.!?…]`, "u");
/** After a stop: a lowercase word means the stop was an abbreviation's ("e.g. the"), not the sentence's end. */
const LOWER_AFTER = new RegExp(`^[${CLOSERS}]*\\s*\\p{Ll}`, "u");

const shapeStarts = (text: string) => SHAPE_START.test(text) && !ELLIPSIS.test(text);
const shapeEnds = (text: string) => SHAPE_END.test(text) && !/(\.\.\.|…)[\s"'”’)\]*_]*$/u.test(text);

/**
 * Whether a quote's words start and end at sentence boundaries. A verified quote is anchored in the book, so the text
 * around it decides: "collaboration consists in generating possibility." is a whole clause, but the book's text
 * before it runs on from a sentence already begun. Where the anchor has no text on a side (the passage starts at the
 * top of a page, or there's no anchor: a paper book's quote), the words' shape is the best guess for that side.
 */
export function sentenceBounds(text: string, anchor: Context | null): SentenceBounds {
  const words = text.trim();
  const prefix = typeof anchor?.prefix === "string" && anchor.prefix.length ? anchor.prefix : null;
  const suffix = typeof anchor?.suffix === "string" && anchor.suffix.length ? anchor.suffix : null;
  const starts = shapeStarts(words) && (prefix === null || ENDED_BEFORE.test(prefix) || BREAK_BEFORE.test(prefix));
  const ends = suffix === null
    ? shapeEnds(words)
    : (shapeEnds(words) && !LOWER_AFTER.test(suffix)) || (!SHAPE_END.test(words) && STOP_AFTER.test(suffix));
  return { starts, ends, judged_by: prefix !== null || suffix !== null ? "source" : "shape" };
}

export const isWholeSentence = (b: SentenceBounds) => b.starts && b.ends;

/**
 * Words that, opening a quote, usually point back to something before it: a pronoun or demonstrative whose referent
 * is in an earlier sentence ("It involves recognizing…"), or a word that answers or follows one ("However", "Thus").
 * Some don't ("It is a little after midnight"), so the check is a hint for a person, never a hold; the commonest of
 * those, an "it" standing for a clause after it and the head of a relative clause, are left out (refersBack).
 */
const REFERRING = new Set([
  "it", "its", "this", "these", "that", "those", "they", "them", "their", "he", "him", "his", "she", "her", "such",
  "and", "but", "however", "thus", "therefore", "hence", "so", "yet", "moreover", "furthermore", "nevertheless",
  "nonetheless", "consequently", "accordingly", "instead",
]);
const FIRST_WORD = new RegExp(`^[${OPENERS}]*(\\p{L}+)(.?)`, "u");
/** "Those who…", "That which…", "He who…": the word is the head of a relative clause that follows, not a pointer back. */
const RELATIVE_HEAD = /^(?:those|that|he|she|they)$/i;
const RELATIVE = /^(?:who|whom|whose|which|that|being)\b/i;
/**
 * "It's hard to forgive…", "It is one of the tragedies… that…", "It turns out that…": an "it" that stands for the
 * clause after it (extraposition, a cleft), with nothing before it to refer to. Read from the first sentence alone.
 */
const DUMMY_IT = /^(?:'s|’s|is|isn't|isn’t|was|wasn't|wasn’t|seems|seemed|appears|turns out|might|may|must|ought|would|could|will)\b/i;
const CLAUSE_AFTER = /\b(?:to|that|whether|how|what|why|when|who)\b/i;

/**
 * The quote's first word when it refers back to words before the quote, as written; null when it doesn't, or when a
 * bracketed clarification follows it ("It [avoiding this threat] involves…"), which names what it refers to.
 */
export function refersBack(text: string): string | null {
  const words = text.trim();
  const m = FIRST_WORD.exec(words);
  if (!m || !REFERRING.has(m[1].toLowerCase())) return null;
  // Past the mark that closes emphasis on the word: "*It* [the threat] involves…".
  const after = words.slice(m[0].length - m[2].length).replace(/^[*_]+/, "");
  const rest = after.trimStart();
  if (rest.startsWith("[")) return null;
  if (RELATIVE_HEAD.test(m[1]) && RELATIVE.test(rest)) return null;
  if (/^it$/i.test(m[1])) {
    const sentence = after.split(/[.!?…]["'”’)\]]*(?:\s|$)/u)[0];
    if (DUMMY_IT.test(sentence.replace(/^\s+/, "")) && CLAUSE_AFTER.test(sentence)) return null;
  }
  return m[1];
}

/**
 * SQL: whether the record q belongs on the refers_back worklist: its first word refers back (kept in quotes.sentence),
 * and no person has read it as standing alone since its opening last changed. A worklist for a person, over quotes
 * saved before anyone judged whether they read alone; agents aren't shown it, since they judge that as they save.
 */
export const REFERS_BACK_SQL = `(q.kind = 'quote' AND q.status != 'unparsed' AND json_extract(q.sentence, '$.refers_back') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM history r WHERE r.quote_id = q.id AND r.kind = 'reads_alone' AND r.after = q.text_key))`;

/** The word that puts a quote on the refers_back worklist, or null when it isn't there. */
export function openingWord(db: DB, id: number): string | null {
  return (db.prepare(`SELECT json_extract(q.sentence, '$.refers_back') FROM quotes q WHERE q.id = ? AND ${REFERS_BACK_SQL}`).pluck().get(id) as string | undefined) ?? null;
}

/**
 * A person's word that a quote opening with a referring word ("It …") reads well on its own, kept in its history with
 * the quote's text key: the quote leaves the refers_back worklist until its opening words change.
 */
export function readsAlone(db: DB, id: number, actor: string, reason?: string): void {
  db.transaction(() => {
    const q = db.prepare("SELECT text_key, sentence FROM quotes WHERE id = ?").get(id) as { text_key: string; sentence: string | null } | undefined;
    if (!q) throw new ToolError(`No quote or note ${id}.`);
    const word = q.sentence ? (JSON.parse(q.sentence) as { refers_back?: string | null }).refers_back : null;
    if (!word) throw new ToolError(`Quote ${id} doesn't open with a word that refers back.`);
    if (db.prepare("SELECT 1 FROM history WHERE quote_id = ? AND kind = 'reads_alone' AND after = ?").get(id, q.text_key)) return;
    db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, now(), "reads_alone", word, q.text_key, actor, reason?.trim() || `Reads on its own, though it opens with “${word}”`);
  })();
}

export interface Promotion { by: string; at: string; reason: string | null }

/** Why a record is held back: tagged private, saved by a generative agent, part of a sentence nobody chose, or not yet checked. */
export type Held = "tagged" | "agent" | "fragment" | "unchecked";

export interface PublicChoice {
  /** Whether the public site shows it (at the quotes level, and for a note only with notes: all). */
  shown: boolean;
  reason: string;
  /** Why it's held back; null when it's shown. */
  held: Held | null;
  /** Set when a person promoted it, and hasn't taken that back. */
  promoted: Promotion | null;
  /** For a quote: whether its words are a whole sentence, and how that was judged; null for a note, or until it's checked. */
  sentence: SentenceBounds | null;
}

// --- The choice, in SQL ----------------------------------------------------------------------------
//
// The choice is made in SQL, so a search can filter on it, count, and page in the store, and the snapshot, the admin
// pages, and the CLI read the one rule. Whether a quote's words are a whole sentence needs the book text around it,
// so that is worked out in code and kept in quotes.sentence: triggers (src/db.ts) clear it when the text or the
// anchor changes, and refreshSentences fills it again. A quote not yet checked is held back, never shown by mistake.

/** The provenance stamp's generative: 1, 0, or NULL when nothing says. */
const GENERATIVE = "(CASE WHEN json_valid(q.provenance) AND json_extract(q.provenance, '$.v') = 1 THEN json_extract(q.provenance, '$.generative') END)";
/** Whether a person promoted the record q (and hasn't taken it back); NULL when there's no promotion in its history. */
export const PROMOTED = `(SELECT h.kind FROM history h WHERE h.quote_id = q.id AND h.kind IN ('promoted', 'unpromoted') ORDER BY h.id DESC LIMIT 1) = 'promoted'`;

/** Why the record q is held back ('tagged', 'agent', 'fragment', or 'unchecked'), or NULL when the public site shows it. */
export const HELD_SQL = `(CASE
  WHEN EXISTS (SELECT 1 FROM quote_tags p WHERE p.quote_id = q.id AND p.tag = 'private' COLLATE NOCASE) THEN 'tagged'
  WHEN ${PROMOTED} THEN NULL
  WHEN ${GENERATIVE} = 1 THEN 'agent'
  WHEN q.kind != 'quote' OR ${GENERATIVE} IS 0 THEN NULL
  WHEN q.sentence IS NULL THEN 'unchecked'
  WHEN NOT (json_extract(q.sentence, '$.starts') AND json_extract(q.sentence, '$.ends')) THEN 'fragment'
  END)`;
// Each case settles the record before the next is read: a promotion, an agent's stamp, or a person's stamp decides it
// whatever the words are, so only a quote the sentence rule still decides is held back while its check is pending.

/**
 * Works out whether each quote's words are a whole sentence, from the anchor's book text where there is one, and keeps
 * it in quotes.sentence. Fills the quotes not yet checked, or with `all` checks every quote again. Returns how many changed.
 */
export function refreshSentences(db: DB, o: { all?: boolean } = {}): number {
  const rows = db.prepare(`SELECT q.id, q.text, q.sentence, (SELECT json_extract(o.raw, '$.anchor') FROM quote_origins o WHERE o.quote_id = q.id
      AND o.kind IN ('agent', 'corpus') AND json_extract(o.raw, '$.anchor') IS NOT NULL ORDER BY o.imported_at DESC, o.rowid DESC LIMIT 1) AS anchor
    FROM quotes q WHERE q.kind = 'quote'${o.all ? "" : " AND q.sentence IS NULL"}`).all() as { id: number; text: string; sentence: string | null; anchor: string | null }[];
  const set = db.prepare("UPDATE quotes SET sentence = ? WHERE id = ?");
  let changed = 0;
  db.transaction(() => {
    for (const r of rows) {
      const next = JSON.stringify({ ...sentenceBounds(r.text, r.anchor ? (JSON.parse(r.anchor) as Context) : null), refers_back: refersBack(r.text) });
      if (next !== r.sentence) {
        set.run(next, r.id);
        changed++;
      }
    }
  })();
  return changed;
}

/** Decides for each record, from HELD_SQL, and says why; built once, so its statements are prepared once. */
export function publicChooser(db: DB): (q: { id: number }) => PublicChoice {
  const read = db.prepare(`SELECT ${HELD_SQL} AS held, ${GENERATIVE} AS generative, json_remove(q.sentence, '$.refers_back') AS sentence FROM quotes q WHERE q.id = ?`);
  const lastPromotion = db.prepare(`SELECT kind, actor, at, reason FROM history WHERE quote_id = ? AND kind IN ('promoted', 'unpromoted')
    ORDER BY id DESC LIMIT 1`);
  return (q) => {
    const row = read.get(q.id) as { held: Held | null; generative: number | null; sentence: string | null } | undefined;
    if (!row) throw new ToolError(`No quote or note ${q.id}.`);
    const last = lastPromotion.get(q.id) as { kind: string; actor: string | null; at: string; reason: string | null } | undefined;
    const promoted = last?.kind === "promoted" ? { by: last.actor ?? "unknown", at: last.at, reason: last.reason } : null;
    const sentence = row.sentence ? (JSON.parse(row.sentence) as SentenceBounds) : null;
    const held = (reason: string): PublicChoice => ({ shown: false, held: row.held, reason, promoted, sentence });
    switch (row.held) {
      case "tagged":
        return held(`Tagged private: it stays off the public site${promoted ? ", though a person promoted it" : ""}.`);
      case "agent":
        return held("Saved by a generative agent: it stays off the public site until a person promotes it.");
      case "unchecked":
        return held("Not yet checked for whole sentences: it stays off the public site until the next import checks it.");
      case "fragment": {
        const part = !sentence!.starts && !sentence!.ends ? "begins and ends mid-sentence" : !sentence!.starts ? "begins mid-sentence" : "ends mid-sentence";
        return held(`Part of a sentence (it ${part}, judged from ${sentence!.judged_by === "source" ? "the book's text" : "its words"}), and not saved by a person: it stays off the public site until a person promotes it.`);
      }
    }
    const reason = promoted ? `Promoted by ${promoted.by}.` : row.generative === 0 ? "Saved by a person." : "A whole sentence, not saved by an agent.";
    return { shown: true, held: null, reason, promoted, sentence };
  };
}

/** The public choice for one record. */
export function publicChoice(db: DB, id: number): PublicChoice {
  return publicChooser(db)({ id });
}

/**
 * Promotes a record to the public site, or with `undo` takes a promotion back (the record then follows the rules
 * above again). A person's act: the admin pages and the CLI call it, and no MCP tool does. Returns the choice after.
 */
export function promote(db: DB, id: number, actor: string, o: { undo?: boolean; reason?: string } = {}): PublicChoice {
  return db.transaction(() => {
    const before = publicChoice(db, id);
    if (!o.undo === !!before.promoted) return before;
    const kind = o.undo ? "unpromoted" : "promoted";
    const reason = o.reason?.trim() || (o.undo ? "Promotion taken back" : "Promoted to the public site");
    db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, now(), kind, JSON.stringify({ shown: before.shown }), null, actor, reason);
    return publicChoice(db, id);
  })();
}
