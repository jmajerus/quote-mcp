import Database from "better-sqlite3";
import { HOME_SCHEME, ToolError } from "./common.js";
import { type DB, getMeta, now, setMeta } from "./db.js";
import { SCHEME, resolvePendingTags } from "./import.js";
import { oneAtATime } from "./rebuild.js";
import { HELD_SQL } from "./selection.js";
import { type ConceptSet, storedSets } from "./sets.js";
import { type WordnetLookup, refreshSynsets, wordnetConfig, wordnetLookup } from "./wordnet.js";

/**
 * Follows schemes in terminology-mcp (`human-work`, or QUOTE_TERMS_SCHEMES, and those added on the admin pages), which is the
 * master of their concepts, labels, slugs, definitions, and relations; the store's concepts and
 * concept_relations for a scheme are its replica
 * (docs/dev-briefs/human-work-from-terminology-mcp.md, on Concept Clusters' subjectsSubscriber). The
 * contract is terminology-mcp's docs/following-changes.md: bootstrap from the scheme's state once, then
 * apply the numbered changes after the cursor, in order, and report how far it got.
 *
 * Each scheme has its own cursor, so one held at a change doesn't stop the others, and a scheme added to the
 * list bootstraps on the next pass. They're reported as one subscriber, through the least far of them.
 *
 * Each change is applied in one transaction with the cursor, so a pass that stops part-way resumes at
 * the right change. Replacing each touched concept with the change's term snapshots is enough to stay
 * correct; the kind decides whether quotes need anything more. A merge, or a retirement with one
 * replacement, re-points the quotes' tags to the replacement (the tag's words stay), with history. A
 * change that needs a person stops the cursor there and is reported as `blocked`, until it's handled and
 * accepted with `quote-mcp terms --accept <n>`:
 *
 *   split              a concept that quotes use was split
 *   retire-ambiguous   a concept that quotes use was retired with no replacement, or several
 *   slug-in-sets       a slug changed that vocab/sets.json names, while that file is in effect
 *
 * Concept sets follow the same way. Any change can carry them in afterSets, not only the set-* kinds: a merge
 * rewrites the definitions that name the merged term. A set names its terms by id, so it needs no hold: an id
 * that isn't a live concept here is left out of it and reported as missing (src/sets.ts).
 *
 * The bootstrap matches terms to concepts by the `quote-mcp:<scheme>:<slug>` alias that terminology-mcp's
 * import gave them, and refuses to apply if a slug differs, so public links never change by surprise. It also
 * refuses a scheme whose slugs aren't unique across it, as the store's are: the changelog keeps each change as
 * it was, so a repeated slug would hold the cursor even after it was renamed.
 */

export const SUBSCRIBER_ID = "quote-mcp";
const SUBSCRIBER_LABEL = "Quote MCP";
export const DEFAULT_TERMINOLOGY_BASE = "http://terminology-mcp.localdomain:8000";
const ACTOR = "terminology-mcp";
const cursorKey = (scheme: string) => `terminology:${scheme}`;
const seededKey = (scheme: string) => `${cursorKey(scheme)}:sets-seeded`;
export const TERMS_INTERVAL_MS = 60_000;
const HEARTBEAT_MS = 5 * 60_000;

export interface Term {
  id: string; scheme?: string; slug: string; formerSlugs?: string[]; label: string; altLabels?: string[]; scopeNote?: string | null;
  status?: "provisional" | "active" | "retired"; replacedBy?: string[]; broader?: string[]; relations?: { type: string; target: string }[];
  links?: { uri: string; match: string }[]; aliases?: string[];
}
export interface TermSet {
  id: string; scheme: string; slug: string; label: string; description?: string | null; kind?: string; ordered?: boolean; members?: string[];
  recipe?: Record<string, unknown> | null; deleted?: boolean;
}
export interface TermScheme { id: string; label: string; description?: string | null; slugScope?: string; hierarchy?: string }
export interface Change { n: number; kind: string; terms?: string[]; after?: Term | null; afterTerms?: Term[]; afterSets?: TermSet[]; reason?: string | null }
export interface Blocked { at: number; code: string; reason: string }
export interface Cursor { log: string; through: number; blocked: Blocked | null }
export interface Problem { code: string; reason: string }

// --- The client ----------------------------------------------------------------------------------

/** TERMINOLOGY_BASE=off turns following off; unset means the LAN server, where the caller names itself. */
export function terminologyConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string; timeoutMs: number } | null {
  const raw = env.TERMINOLOGY_BASE?.trim() ?? "";
  if (raw.toLowerCase() === "off") return null;
  return { baseUrl: (raw || DEFAULT_TERMINOLOGY_BASE).replace(/\/+$/, ""), timeoutMs: 10_000 };
}

/** The meta key for the schemes added on /admin/schemes, as a JSON list of slugs. */
const ADDED_KEY = "followed-schemes";
const addedSchemes = (db: DB) => JSON.parse(getMeta(db, ADDED_KEY) ?? "[]") as string[];

function setAdded(db: DB, scheme: string, added: boolean): void {
  db.transaction(() => {
    const others = addedSchemes(db).filter((s) => s !== scheme);
    setMeta(db, ADDED_KEY, JSON.stringify(added ? [...others, scheme] : others));
  }).immediate();
}

/** The schemes to follow: the settings' (configuredSchemes), then those added on the admin pages. */
export const followedSchemes = (db: DB, env: NodeJS.ProcessEnv = process.env): string[] => [...new Set([...configuredSchemes(env), ...addedSchemes(db)])];

/** The schemes QUOTE_TERMS_SCHEMES names (slugs, separated by commas); human-work alone when it's unset. */
export function configuredSchemes(env: NodeJS.ProcessEnv = process.env): string[] {
  const schemes = [...new Set((env.QUOTE_TERMS_SCHEMES ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  const bad = schemes.find((s) => !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s));
  if (bad) throw new Error(`QUOTE_TERMS_SCHEMES has "${bad}", which isn't a scheme's slug (${HOME_SCHEME},peace-studies, say).`);
  return schemes.length ? schemes : [HOME_SCHEME];
}

export class TerminologyError extends Error {
  /** 0 when the server couldn't be reached. */
  constructor(readonly status: number, message: string, readonly body: Record<string, unknown> | null = null) {
    super(message);
  }
}

export interface TerminologyClient {
  baseUrl: string;
  /** Every scheme it has, with how many live terms each has. */
  schemes(): Promise<(TermScheme & { terms: number })[]>;
  state(scheme: string): Promise<{ log: string; version: number; head?: number; schemes?: TermScheme[]; terms: Term[]; sets?: TermSet[] }>;
  changes(since: number, scheme: string): Promise<{ log: string; version: number; changes: Change[] }>;
  reportProgress(report: Record<string, unknown>): Promise<unknown>;
  propose(proposal: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function terminologyClient({ baseUrl, timeoutMs = 10_000, fetchImpl = fetch }: { baseUrl: string; timeoutMs?: number; fetchImpl?: typeof fetch }): TerminologyClient {
  const request = async (method: string, path: string, payload?: unknown) => {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method, headers: payload === undefined ? {} : { "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new TerminologyError(0, `terminology-mcp unreachable at ${baseUrl}: ${(error as Error).message}`);
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const detail = body?.error ?? body?.reason ?? "";
      throw new TerminologyError(res.status, `terminology-mcp ${method} ${path.split("?")[0]} answered ${res.status}${detail ? `: ${detail}` : ""}`, body);
    }
    return body as never;
  };
  return {
    baseUrl,
    schemes: async () => {
      // It has no list of schemes alone; the whole state has them.
      const { schemes = [], terms }: { schemes?: TermScheme[]; terms: Term[] } = await request("GET", "/api/state");
      const live = new Map<string | undefined, number>();
      for (const t of terms) if (t.status !== "retired") live.set(t.scheme, (live.get(t.scheme) ?? 0) + 1);
      return schemes.map((s) => ({ ...s, terms: live.get(s.id) ?? 0 }));
    },
    state: (scheme) => request("GET", `/api/state?scheme=${encodeURIComponent(scheme)}`),
    changes: (since, scheme) => request("GET", `/api/changes?since=${since}&scheme=${encodeURIComponent(scheme)}`),
    reportProgress: (report) => request("POST", `/api/subscribers/${SUBSCRIBER_ID}/progress`, report),
    propose: (proposal) => request("POST", "/api/proposals", proposal),
  };
}

// --- Terms as concepts ---------------------------------------------------------------------------

const STATUS: Record<string, string> = { provisional: "provisional", active: "confirmed", retired: "retired" };
const RELATION: Record<string, string> = { related: "related", opposite: "inverse" };
/** close_match holds the concept's WordNet link (the old site's, or an Open English WordNet synset); other close matches stay in terminology-mcp. */
const WORDNET = /wordnet|\/wn\d+\/|^https:\/\/en-word\.net\//i;

interface Local { id: number; slug: string; label: string; alt_labels: string; definition: string | null; close_match: string | null; status: string; term_id: string | null }

/** The concept row a term becomes. */
function fields(t: Term) {
  return {
    slug: t.slug, label: t.label, alt_labels: JSON.stringify(t.altLabels ?? []), definition: t.scopeNote || null,
    close_match: t.links?.find((l) => l.match === "closeMatch" && WORDNET.test(l.uri))?.uri ?? null,
    status: STATUS[t.status ?? "active"] ?? "confirmed", former_slugs: JSON.stringify(t.formerSlugs ?? []), term_id: t.id,
    source: t.aliases?.find((a) => a.startsWith("drupal:kid:")) ?? null,
  };
}

const inScheme = (scheme: string) => (t: Term) => !t.scheme || t.scheme === scheme;
const aliasSlug = (t: Term, scheme: string) => {
  const prefix = `quote-mcp:${scheme}:`;
  return t.aliases?.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? null;
};
/** The scheme's term snapshots a change carries: every touched term's, or the new term's for an addition. */
const snapshotsOf = (c: Change, scheme: string) => (c.afterTerms ?? (c.after?.id ? [c.after] : [])).filter(inScheme(scheme));

class Hold extends Error {
  constructor(readonly code: string, reason: string) {
    super(reason);
  }
}

function schemeId(db: DB, scheme: string): number {
  const id = db.prepare("SELECT id FROM schemes WHERE slug = ?").pluck().get(scheme) as number | undefined;
  if (id !== undefined) return id;
  const { label, description } = scheme === SCHEME.slug ? SCHEME : { label: scheme, description: null };
  return db.prepare("INSERT INTO schemes (slug, label, description, created_at) VALUES (?, ?, ?, ?) RETURNING id").pluck().get(scheme, label, description, now()) as number;
}

/** What a scheme's name and description would change to, as a line for the log; none when they're the same. */
function schemeChange(db: DB, scheme: string, about: TermScheme | undefined): string[] {
  if (!about?.label) return [];
  const row = db.prepare("SELECT label, description FROM schemes WHERE slug = ?").get(scheme) as { label: string; description: string | null } | undefined;
  return row?.label === about.label && (row.description || null) === (about.description || null) ? [] : [`scheme ${scheme}: ${about.label}`];
}

/** Writes a scheme's name and description, adding the scheme if it's new here; readers see it as a collection. */
function writeScheme(db: DB, scheme: string, about: TermScheme | undefined): string[] {
  const lines = schemeChange(db, scheme, about);
  const id = schemeId(db, scheme);
  if (lines.length) db.prepare("UPDATE schemes SET label = ?, description = ? WHERE id = ?").run(about!.label, about!.description || null, id);
  return lines;
}

const byTerm = (db: DB, termId: string) => db.prepare("SELECT * FROM concepts WHERE term_id = ?").get(termId) as Local | undefined;

/** Overwrites the terms' concepts (adding new ones), then their relations. Throws Hold when one can't be written. */
function writeTerms(db: DB, terms: Term[], schemeSlug: string): void {
  const scheme = schemeId(db, schemeSlug);
  const stamp = now();
  const update = db.prepare(`UPDATE concepts SET slug = @slug, label = @label, alt_labels = @alt_labels, definition = @definition, close_match = @close_match,
    status = @status, former_slugs = @former_slugs, source = COALESCE(@source, source), updated_at = @stamp WHERE term_id = @term_id`);
  const insert = db.prepare(`INSERT INTO concepts (scheme_id, slug, label, alt_labels, definition, close_match, status, former_slugs, term_id, source, created_at, updated_at)
    VALUES (@scheme, @slug, @label, @alt_labels, @definition, @close_match, @status, @former_slugs, @term_id, @source, @stamp, @stamp)`);
  for (const t of terms) {
    try {
      if (!update.run({ ...fields(t), stamp }).changes) insert.run({ ...fields(t), scheme, stamp });
    } catch (error) {
      if ((error as { code?: string }).code !== "SQLITE_CONSTRAINT_UNIQUE") throw error;
      throw new Hold("slug-clash", `"${t.label}" has the slug ${t.slug}, which another concept here has`);
    }
  }
  // A term's own edges are its broader terms and its symmetric relations, stored here in both
  // directions. Its children's edges are theirs, and stay.
  const idOf = (termId: string, from: Term) => {
    const id = db.prepare("SELECT id FROM concepts WHERE term_id = ?").pluck().get(termId) as number | undefined;
    if (id === undefined) throw new Hold("unknown-term", `"${from.label}" names term ${termId}, which isn't here`);
    return id;
  };
  const clear = db.prepare(`DELETE FROM concept_relations WHERE (from_id = @id AND type IN ('broader', 'related', 'inverse'))
    OR (to_id = @id AND type IN ('narrower', 'related', 'inverse'))`);
  const add = db.prepare("INSERT OR IGNORE INTO concept_relations (from_id, to_id, type) VALUES (?, ?, ?)");
  for (const t of terms) clear.run({ id: idOf(t.id, t) });
  for (const t of terms) {
    const id = idOf(t.id, t);
    for (const b of t.broader ?? []) {
      const parent = idOf(b, t);
      add.run(id, parent, "broader");
      add.run(parent, id, "narrower");
    }
    for (const r of t.relations ?? []) {
      const type = RELATION[r.type];
      if (!type) continue;
      // A related or opposite term may be in another scheme. One that isn't here is skipped: when its scheme is followed,
      // its own snapshot names this term too, and adds the relation. Broader stays in the scheme.
      const other = db.prepare("SELECT id FROM concepts WHERE term_id = ?").pluck().get(r.target) as number | undefined;
      if (other === undefined) continue;
      add.run(id, other, type);
      add.run(other, id, type);
    }
  }
}

/** Quotes whose tags or marks use a concept. */
function usedBy(db: DB, conceptId: number): number[] {
  return db.prepare("SELECT quote_id FROM quote_tags WHERE concept_id = ? UNION SELECT quote_id FROM quote_kwic WHERE concept_id = ?").pluck().all(conceptId, conceptId) as number[];
}

/** Points a retired concept's tags and marks at its replacement, keeping their words, with a history entry per quote. */
function repoint(db: DB, from: Local, to: Local, why: string): number {
  const quotes = usedBy(db, from.id);
  const history = db.prepare("INSERT INTO history (quote_id, at, kind, before, after, actor, reason) VALUES (?, ?, 'concept_replaced', ?, ?, ?, ?)");
  const stamp = now();
  for (const q of quotes) history.run(q, stamp, JSON.stringify({ concept: from.slug }), JSON.stringify({ concept: to.slug }), ACTOR, why);
  db.prepare("UPDATE quote_tags SET concept_id = ? WHERE concept_id = ?").run(to.id, from.id);
  db.prepare("UPDATE quote_kwic SET concept_id = ? WHERE concept_id = ?").run(to.id, from.id);
  return quotes.length;
}

/** The sets in vocab/sets.json that name a slug of the scheme. */
function setsNaming(sets: ConceptSet[], slug: string, scheme: string): string[] {
  return sets.filter((s) => s.scheme === scheme && [s.concepts, s.around, s.narrower, s.exclude].some((l) => l?.includes(slug))).map((s) => s.slug);
}

/** Writes a set's snapshot, keeping the slug it had as a former one; a deleted set's row goes. */
function writeSet(db: DB, set: TermSet): void {
  if (set.deleted) {
    db.prepare("DELETE FROM concept_sets WHERE id = ?").run(set.id);
    return;
  }
  const row = db.prepare("SELECT slug, former_slugs FROM concept_sets WHERE id = ?").get(set.id) as { slug: string; former_slugs: string } | undefined;
  const former = new Set(JSON.parse(row?.former_slugs ?? "[]") as string[]);
  if (row && row.slug !== set.slug) former.add(row.slug);
  former.delete(set.slug);
  db.prepare(`INSERT INTO concept_sets (id, scheme, slug, label, description, kind, ordered, members, recipe, former_slugs, updated_at)
    VALUES (@id, @scheme, @slug, @label, @description, @kind, @ordered, @members, @recipe, @former, @stamp)
    ON CONFLICT (id) DO UPDATE SET slug = excluded.slug, label = excluded.label, description = excluded.description, kind = excluded.kind, ordered = excluded.ordered,
      members = excluded.members, recipe = excluded.recipe, former_slugs = excluded.former_slugs, updated_at = excluded.updated_at`).run({
    id: set.id, scheme: set.scheme, slug: set.slug, label: set.label, description: set.description || null, kind: set.kind ?? "theme", ordered: set.ordered ? 1 : 0,
    members: JSON.stringify(set.members ?? []), recipe: set.recipe ? JSON.stringify(set.recipe) : null, former: JSON.stringify([...former]), stamp: now(),
  });
}

/** Applies the set snapshots a change carries, whatever its kind; its `after` may be a term even on a set-changed, so only afterSets is read. */
function applySets(db: DB, change: Change, scheme: string): string[] {
  const sets = (change.afterSets ?? []).filter((s) => s.scheme === scheme);
  for (const set of sets) writeSet(db, set);
  return sets.map((s) => `${change.kind}: set ${s.slug}${s.deleted ? " (deleted)" : ""}`);
}

/** Makes the scheme's sets in the store exactly these (a bootstrap, or the one backfill), keeping former slugs of the ones that stay. */
function replaceSets(db: DB, sets: TermSet[], scheme: string): void {
  const keep = new Set(sets.map((s) => s.id));
  for (const id of db.prepare("SELECT id FROM concept_sets WHERE scheme = ?").pluck().all(scheme) as string[]) if (!keep.has(id)) db.prepare("DELETE FROM concept_sets WHERE id = ?").run(id);
  for (const set of sets) writeSet(db, set);
}

const SCHEME_KINDS = new Set(["scheme-added", "scheme-changed"]);
const SET_KINDS = new Set(["set-added", "set-changed", "set-deleted"]);
const APPLIED = new Set(["imported", "added", "noted", "labelled", "updated", "moved", "slugged", "merged", "retired", "split"]);
const quotes = (n: number) => `${n} quote${n === 1 ? "" : "s"}`;

/**
 * Applies one change to the store, or throws Hold for one that needs a person. Run it in a transaction:
 * a hold thrown after some writes leaves nothing behind. Returns a line for each thing it did.
 */
export function applyChange(db: DB, change: Change, sets: ConceptSet[], scheme: string = HOME_SCHEME): string[] {
  // These carry no terms to apply, but any change can carry sets, and a change passed isn't seen again.
  if (SCHEME_KINDS.has(change.kind)) {
    const about = change.after as TermScheme | null | undefined;
    return [...(about?.id === scheme ? writeScheme(db, scheme, about) : []), ...applySets(db, change, scheme)];
  }
  if (SET_KINDS.has(change.kind)) return applySets(db, change, scheme);
  if (!APPLIED.has(change.kind)) throw new Hold("unknown-change", `Change kind "${change.kind}" isn't one Quote MCP knows`);
  const terms = snapshotsOf(change, scheme);
  const lines: string[] = [];
  const replacing: [Local, string][] = [];
  // The file names slugs, and is in effect only while the store has no sets of its own.
  const fileSets = storedSets(db).length ? [] : sets;
  for (const t of terms) {
    const row = byTerm(db, t.id);
    if (!row) continue;
    if (row.slug !== t.slug) {
      const named = setsNaming(fileSets, row.slug, scheme);
      if (named.length) throw new Hold("slug-in-sets", `The slug ${row.slug} became ${t.slug}, and vocab/sets.json names it (${named.join(", ")})`);
    }
    if (row.status === "retired" || t.status !== "retired") continue;
    const used = usedBy(db, row.id).length;
    const into = t.replacedBy ?? [];
    if (change.kind === "split" && used) throw new Hold("split", `"${row.label}" was split, and ${quotes(used)} use it: a person decides where they go`);
    if (change.kind !== "split" && into.length === 1) replacing.push([row, into[0]]);
    else if (used) throw new Hold("retire-ambiguous", `"${row.label}" was retired with ${into.length} replacements, and ${quotes(used)} use it: a person decides where they go`);
  }
  writeTerms(db, terms, scheme);
  if (terms.length) lines.push(`${change.kind}: ${terms.map((t) => `${t.slug}${t.status === "retired" ? " (retired)" : ""}`).join(", ")}`);
  for (const [from, termId] of replacing) {
    const to = byTerm(db, termId);
    if (!to || to.status === "retired") throw new Hold("retire-ambiguous", `"${from.label}" was replaced by a term that isn't a live concept here`);
    const n = repoint(db, from, to, `terminology-mcp change ${change.n} (${change.kind}): ${from.slug} became ${to.slug}`);
    if (n) lines.push(`re-pointed ${quotes(n)} from ${from.slug} to ${to.slug}`);
  }
  lines.push(...applySets(db, change, scheme));
  return lines;
}

// --- The cursor ----------------------------------------------------------------------------------

export class CursorMovedError extends Error {
  constructor() {
    super("The terminology cursor moved during this pass (another run, or an --accept); the next pass starts from it.");
  }
}

export function readCursor(db: DB, scheme: string = HOME_SCHEME): Cursor | null {
  const value = getMeta(db, cursorKey(scheme));
  return value ? (JSON.parse(value) as Cursor) : null;
}

/** Writes the cursor if it's still at `expected` (null: there's none yet); call it in the transaction that applied the change. */
function writeCursor(db: DB, cursor: Cursor, expected: number | null, scheme: string): void {
  const current = readCursor(db, scheme);
  if ((current?.through ?? null) !== expected || (current && current.log !== cursor.log)) throw new CursorMovedError();
  setMeta(db, cursorKey(scheme), JSON.stringify(cursor));
}

export function clearCursor(db: DB, scheme: string = HOME_SCHEME): void {
  db.prepare("DELETE FROM meta WHERE key = ?").run(cursorKey(scheme));
}

// --- Bootstrap -----------------------------------------------------------------------------------

/** Problems that stop the bootstrap: applying it would change a slug, or attach a term to the wrong concept, or the scheme can repeat a slug. */
const BLOCKING = new Set(["slug-mismatch", "term-mismatch", "slug-clash", "slug-scope"]);

/**
 * How the scheme's terms line up with the store's concepts: which concept each term is (by its term id,
 * else its quote-mcp alias), what would change, and what doesn't match.
 */
export function planBootstrap(db: DB, terms: Term[], scheme: string = HOME_SCHEME, about?: TermScheme) {
  const rows = db.prepare("SELECT c.* FROM concepts c JOIN schemes s ON s.id = c.scheme_id WHERE s.slug = ?").all(scheme) as Local[];
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const byId = new Map(rows.filter((r) => r.term_id).map((r) => [r.term_id!, r]));
  const matches: [Local, Term][] = [];
  const added: Term[] = [];
  const changes: string[] = schemeChange(db, scheme, about);
  const problems: Problem[] = [];
  if (about && about.slugScope !== "scheme") {
    problems.push({ code: "slug-scope", reason: `${scheme}'s slugs are unique only among siblings, and the store needs them unique across the scheme: change the scheme's slug setting in terminology-mcp` });
  }
  for (const t of terms) {
    const alias = aliasSlug(t, scheme);
    const row = byId.get(t.id) ?? (alias ? bySlug.get(alias) : undefined);
    if (!row) {
      if (bySlug.has(t.slug)) problems.push({ code: "slug-clash", reason: `Term ${t.id} "${t.label}" has the slug ${t.slug}, but isn't the concept with it here` });
      else added.push(t);
      continue;
    }
    if (row.term_id && row.term_id !== t.id) problems.push({ code: "term-mismatch", reason: `${row.slug} is term ${row.term_id} here, but ${t.id} names it` });
    if (row.slug !== t.slug) problems.push({ code: "slug-mismatch", reason: `${row.slug} is ${t.slug} in terminology-mcp` });
    matches.push([row, t]);
    const want = fields(t);
    for (const k of ["label", "alt_labels", "definition", "close_match", "status"] as const) {
      if ((row[k] ?? null) !== want[k]) changes.push(`${row.slug}: ${k} ${JSON.stringify(row[k])} -> ${JSON.stringify(want[k])}`);
    }
  }
  const matched = new Set(matches.map(([r]) => r.id));
  for (const r of rows) if (!matched.has(r.id)) problems.push({ code: "not-in-terminology", reason: `${r.slug} isn't in terminology-mcp's ${scheme}; it's left as it is` });

  // Relations, by slug: what the terms say against what's stored.
  const slugOf = new Map(terms.map((t) => [t.id, t.slug]));
  const want = new Set<string>();
  for (const t of terms) {
    for (const b of t.broader ?? []) want.add(`${t.slug} broader ${slugOf.get(b)}`).add(`${slugOf.get(b)} narrower ${t.slug}`);
    for (const r of t.relations ?? []) if (RELATION[r.type] && slugOf.has(r.target)) want.add(`${t.slug} ${RELATION[r.type]} ${slugOf.get(r.target)}`).add(`${slugOf.get(r.target)} ${RELATION[r.type]} ${t.slug}`);
  }
  const have = new Set((db.prepare(`SELECT a.slug || ' ' || r.type || ' ' || b.slug FROM concept_relations r JOIN concepts a ON a.id = r.from_id JOIN concepts b ON b.id = r.to_id
    JOIN schemes s ON s.id = a.scheme_id WHERE s.slug = ? AND b.scheme_id = a.scheme_id`).pluck().all(scheme) as string[]));
  for (const e of want) if (!have.has(e)) changes.push(`relation ${e}: added`);
  for (const e of have) if (!want.has(e)) changes.push(`relation ${e}: removed`);
  return { matches, added, changes, problems, blocked: problems.some((p) => BLOCKING.has(p.code)) };
}

// --- A pass --------------------------------------------------------------------------------------

export interface SyncResult {
  outcome: "bootstrap" | "bootstrapped" | "bootstrap-held" | "rebuilt" | "applied" | "current" | "held";
  log: string | null; through: number | null; head?: number; blocked?: Blocked | null; reset?: boolean;
  /** What was applied, or with apply false, what would be. */
  lines: string[];
  problems?: Problem[];
}

async function bootstrap(db: DB, client: TerminologyClient, apply: boolean, scheme: string): Promise<SyncResult> {
  const state = await client.state(scheme).catch((error: unknown) => {
    if (error instanceof TerminologyError && error.status === 404) {
      throw new TerminologyError(404, `terminology-mcp has no ${scheme} scheme${scheme === HOME_SCHEME
        ? " yet: import a quote-mcp export there first (docs/dev-briefs/human-work-from-terminology-mcp.md, Deploying it)" : ": make it there, or stop following it here"}.`, error.body);
    }
    throw error;
  });
  const terms = state.terms.filter(inScheme(scheme));
  const about = state.schemes?.find((s) => s.id === scheme);
  const plan = planBootstrap(db, terms, scheme, about);
  const base = { log: state.log, through: state.version, head: state.head ?? state.version, problems: plan.problems };
  const sets = (state.sets ?? []).filter((set) => set.scheme === scheme && !set.deleted);
  const lines = [`${plan.matches.length} terms matched to concepts, ${plan.added.length} new`, ...plan.added.map((t) => `add ${t.slug}`), ...plan.changes, ...sets.map((set) => `set ${set.slug}`)];
  if (plan.blocked) return { outcome: "bootstrap-held", ...base, lines };
  if (!apply) return { outcome: "bootstrap", ...base, lines };
  db.transaction(() => {
    const attach = db.prepare("UPDATE concepts SET term_id = ? WHERE id = ?");
    writeScheme(db, scheme, about);
    for (const [row, t] of plan.matches) attach.run(t.id, row.id);
    writeTerms(db, terms, scheme);
    replaceSets(db, sets, scheme);
    setMeta(db, seededKey(scheme), state.log);
    writeCursor(db, { log: state.log, through: state.version, blocked: null }, null, scheme);
  }).immediate();
  return { outcome: "bootstrapped", ...base, lines, reset: true };
}

/**
 * A store already following when this build arrived passed any set changes before it without keeping them, and
 * can't see them again in the changelog. So once, when it has caught up, it takes the sets from the state. That
 * waits for a pass where the state is at the cursor, since the state's sets can name terms not applied yet.
 */
async function seedSets(db: DB, client: TerminologyClient, result: SyncResult, apply: boolean, scheme: string): Promise<SyncResult> {
  if (result.blocked || getMeta(db, seededKey(scheme))) return result;
  let state: Awaited<ReturnType<TerminologyClient["state"]>>;
  try {
    state = await client.state(scheme);
  } catch (error) {
    if (error instanceof TerminologyError) return result;
    throw error;
  }
  if (state.log !== result.log || state.version !== result.through) return result;
  const sets = (state.sets ?? []).filter((set) => set.scheme === scheme && !set.deleted);
  const lines = [...result.lines, ...sets.map((set) => `set ${set.slug}, from the state`)];
  if (!apply) return { ...result, lines };
  const seeded = db.transaction(() => {
    const cursor = readCursor(db, scheme);
    if (cursor?.log !== state.log || cursor.through !== state.version) return false;
    replaceSets(db, sets, scheme);
    setMeta(db, seededKey(scheme), state.log);
    return true;
  }).immediate();
  if (!seeded) return result;
  return { ...result, lines, outcome: sets.length ? "applied" : result.outcome };
}

const ROLLBACK = new Error("dry run");

/**
 * One pass over one scheme: bootstrap when there's no cursor, else apply the changes after it in order, stopping at the
 * first that needs a person. With apply false the same work runs and is rolled back, so `lines` says
 * exactly what a pass would do and `blocked` where it would stop.
 */
export async function runTermSync({ db, client, sets, apply = true, scheme = HOME_SCHEME }: { db: DB; client: TerminologyClient; sets: ConceptSet[]; apply?: boolean; scheme?: string }): Promise<SyncResult> {
  const cursor = readCursor(db, scheme);
  if (!cursor) return bootstrap(db, client, apply, scheme);
  let response: Awaited<ReturnType<TerminologyClient["changes"]>> | null;
  try {
    response = await client.changes(cursor.through, scheme);
  } catch (error) {
    // `since` past the head: the store was rebuilt under the same log id.
    if (!(error instanceof TerminologyError && error.status === 400)) throw error;
    response = null;
  }
  if (!response || response.log !== cursor.log) {
    if (apply) clearCursor(db, scheme);
    return { outcome: "rebuilt", log: response?.log ?? null, through: cursor.through, lines: [] };
  }
  const { log, version } = response;
  const pass = () => {
    let through = cursor.through;
    let blocked: Blocked | null = null;
    const lines: string[] = [];
    for (const change of response.changes) {
      try {
        lines.push(...db.transaction(() => {
          const done = applyChange(db, change, sets, scheme);
          writeCursor(db, { log, through: change.n, blocked: null }, through, scheme);
          return done;
        }).immediate().map((l) => `${change.n} ${l}`));
        through = change.n;
      } catch (error) {
        if (!(error instanceof Hold)) throw error;
        blocked = { at: change.n, code: error.code, reason: error.message };
        break;
      }
    }
    const written = through;
    if (!blocked) through = version;
    db.transaction(() => writeCursor(db, { log, through, blocked }, written, scheme)).immediate();
    return { outcome: blocked ? "held" as const : through > cursor.through ? "applied" as const : "current" as const, log, through, head: version, blocked, lines };
  };
  if (apply) return seedSets(db, client, pass(), true, scheme);
  let result: SyncResult | undefined;
  try {
    db.transaction(() => {
      result = pass();
      throw ROLLBACK;
    })();
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  return seedSets(db, client, result!, false, scheme);
}

/**
 * Marks the change the cursor is held at as handled by a person: its terms are written as they are, and
 * the cursor moves past it. `repointTo` (a slug) re-points the quotes of the concepts it retired, for a
 * split or a retirement a person has decided; without it they keep the retired concept.
 */
export async function acceptHeldChange({ db, client, n, repointTo, scheme = HOME_SCHEME }: { db: DB; client: TerminologyClient; n: number; repointTo?: string; scheme?: string }) {
  const cursor = readCursor(db, scheme);
  if (!cursor?.blocked) throw new Error("The subscriber isn't held at any change.");
  if (cursor.blocked.at !== n) throw new Error(`The subscriber is held at change ${cursor.blocked.at}, not ${n}.`);
  const response = await client.changes(cursor.through, scheme);
  if (response.log !== cursor.log) throw new Error("terminology-mcp's log changed; the next pass bootstraps again.");
  const change = response.changes.find((c) => c.n === n);
  if (!change) throw new Error(`Change ${n} isn't after the cursor (${cursor.through}).`);
  const lines: string[] = [];
  db.transaction(() => {
    const terms = snapshotsOf(change, scheme);
    const retiring = terms.map((t) => [byTerm(db, t.id), t] as const).filter(([row, t]) => row && row.status !== "retired" && t.status === "retired").map(([row]) => row!);
    writeTerms(db, terms, scheme);
    if (repointTo) {
      const to = db.prepare("SELECT * FROM concepts c WHERE slug = ? AND status != 'retired' AND scheme_id = (SELECT id FROM schemes WHERE slug = ?)").get(repointTo, scheme) as Local | undefined;
      if (!to) throw new Error(`No live concept ${repointTo} in ${scheme}.`);
      for (const from of retiring) {
        const count = repoint(db, from, to, `terminology-mcp change ${n} (${change.kind}), accepted by hand: ${from.slug} became ${to.slug}`);
        lines.push(`re-pointed ${quotes(count)} from ${from.slug} to ${to.slug}`);
      }
    }
    lines.push(...applySets(db, change, scheme));
    writeCursor(db, { log: cursor.log, through: n, blocked: null }, cursor.through, scheme);
  }).immediate();
  return { log: cursor.log, through: n, change, lines };
}

// --- Progress ------------------------------------------------------------------------------------

export type Progress = Pick<SyncResult, "log" | "through" | "blocked" | "reset"> & { schemes?: string[] };

/**
 * How far the followed schemes have got, as the one subscriber terminology-mcp knows: through the least far of them,
 * at the first change one is held at. A scheme that has never bootstrapped is left out. Null when none has, or while
 * one has to bootstrap again (its cursor was cleared, or is on another log): the rest alone would read as all that's
 * followed, and as further along than the store is.
 */
export function followedProgress(db: DB, schemes: string[]): Progress | null {
  // A bootstrap gives the scheme's concepts their term ids, and clearing the cursor leaves them.
  const bootstrapped = db.prepare("SELECT 1 FROM concepts c JOIN schemes s ON s.id = c.scheme_id WHERE s.slug = ? AND c.term_id IS NOT NULL LIMIT 1").pluck();
  const cursors: (Cursor & { scheme: string })[] = [];
  for (const scheme of schemes) {
    const cursor = readCursor(db, scheme);
    if (cursor) cursors.push({ scheme, ...cursor });
    else if (bootstrapped.get(scheme)) return null;
  }
  if (!cursors.length || cursors.some((c) => c.log !== cursors[0].log)) return null;
  const held = cursors.flatMap((c) => (c.blocked ? [c.blocked] : [])).sort((a, b) => a.at - b.at);
  return { log: cursors[0].log, through: Math.min(...cursors.map((c) => c.through)), blocked: held[0] ?? null, schemes: cursors.map((c) => c.scheme) };
}

export function progressReport(result: Progress): Record<string, unknown> {
  return {
    log: result.log, through: result.through, label: SUBSCRIBER_LABEL, schemes: result.schemes ?? [HOME_SCHEME],
    ...(result.blocked ? { blocked: result.blocked } : {}), ...(result.reset ? { reset: true } : {}),
  };
}

/** Reports progress; a cursor behind the last report (wiped, or restored from a backup) is resent with reset. */
export async function reportProgress(client: TerminologyClient, result: Progress): Promise<unknown> {
  const report = progressReport(result);
  try {
    return await client.reportProgress(report);
  } catch (error) {
    if (error instanceof TerminologyError && error.status === 409 && Number.isInteger(error.body?.through)) return client.reportProgress({ ...report, reset: true });
    throw error;
  }
}

// --- In the server -------------------------------------------------------------------------------

export interface SchemeSyncStatus { phase: "off" | "pending" | "ok" | "held" | "error"; through: number | null; head: number | null; blocked: Blocked | null; error: string | null; at: string | null }
/** The whole subscriber's status, the worst of its schemes', and each scheme's own. */
export interface TermSyncStatus extends SchemeSyncStatus { schemes: Record<string, SchemeSyncStatus> }

const PHASES = ["error", "held", "pending", "ok", "off"] as const;

function overall(schemes: Record<string, SchemeSyncStatus>): TermSyncStatus {
  const all = Object.values(schemes);
  const worst = PHASES.map((phase) => all.find((s) => s.phase === phase)).find(Boolean);
  if (!worst) return { phase: "off", through: null, head: null, blocked: null, error: null, at: null, schemes };
  const throughs = all.flatMap((s) => (s.through === null ? [] : [s.through]));
  const heads = all.flatMap((s) => (s.head === null ? [] : [s.head]));
  return { ...worst, through: throughs.length ? Math.min(...throughs) : null, head: heads.length ? Math.max(...heads) : null,
    blocked: all.flatMap((s) => (s.blocked ? [s.blocked] : [])).sort((a, b) => a.at - b.at)[0] ?? null, schemes };
}

export const termSyncEnabled = (env: NodeJS.ProcessEnv = process.env) => env.QUOTE_TERMS_SYNC?.trim().toLowerCase() === "on";

/** A scheme on /admin/schemes: one terminology-mcp has, or one followed that it doesn't. */
export interface SchemeChoice {
  id: string; label: string; description: string; terms: number | null;
  followed: boolean;
  /** Followed because the settings say so, so it can't be stopped from a page. */
  configured: boolean;
  status: SchemeSyncStatus | null;
}
/** How long a page waits for the concepts it proposed. A slow pass finishes after the page has answered. */
const PROPOSED_WAIT_MS = 5_000;
/** What the admin pages use to see, add, and drop schemes, and to make tags concepts. */
export interface SchemeFollower {
  /**
   * The followed schemes, then those that suit quotes: concept graphs, whose terms are ideas joined to each other, with
   * slugs unique across the scheme. The others there are classifications, markup vocabularies, and lists of things.
   * With terminology-mcp unreachable, only the followed ones, and `error` says so.
   */
  list(): Promise<{ schemes: SchemeChoice[]; error: string | null }>;
  /** Adds a scheme and starts a pass that brings it. Throws a ToolError, and adds nothing, when it couldn't be brought. */
  follow(scheme: string): Promise<void>;
  /** Stops following a scheme that was added. Its concepts and cursor stay, so following it again carries on. */
  unfollow(scheme: string): void;
  /** The followed schemes, from the store alone: where a tag can be made a concept. */
  followed(): { id: string; label: string }[];
  /**
   * Proposes tags that aren't concepts to a followed scheme, each with a quote that has it, then waits a few seconds
   * for the pass that brings them and links their quotes. One that's refused doesn't stop the others.
   */
  propose(tags: string[], scheme: string): Promise<{ proposed: string[]; failed: { tag: string; reason: string }[] }>;
}
/** `follower` is absent while following is off. */
export interface TermSync { status: () => TermSyncStatus; follower?: SchemeFollower }

/**
 * Follows the schemes (followedSchemes, read again each pass) every minute while the server is up, when QUOTE_TERMS_SYNC=on, through its own
 * writable connection to the store (the server's other one is read-only). Reports when the cursor or the
 * hold changes, and every five minutes besides, so terminology-mcp's lastSeen means alive. `onApplied`
 * runs after a pass that changed the store (the public snapshot is rebuilt then). After each pass, concepts
 * whose WordNet link is new or changed get their synset from the WordNet server (src/wordnet.ts; WORDNET_SPARQL),
 * which never holds up the terms: a failed lookup is logged and tried again next pass. A scheme that fails
 * doesn't stop the others. Returns its status, for /health, and what the admin pages add schemes with.
 */
export function startTermSync({ file, sets, env = process.env, onApplied, client, intervalMs = TERMS_INTERVAL_MS, wordnet }: {
  file: string; sets: ConceptSet[]; env?: NodeJS.ProcessEnv; onApplied?: () => void; client?: TerminologyClient; intervalMs?: number;
  wordnet?: { lookup: WordnetLookup; graph: string } | null;
}): TermSync {
  const configured = configuredSchemes(env);
  const config = terminologyConfig(env);
  if (!termSyncEnabled(env) || (!client && !config)) return { status: () => overall({}) };
  const target = client ?? terminologyClient(config!);
  const db = new Database(file, { fileMustExist: true });
  db.pragma("busy_timeout = 30000");
  db.pragma("foreign_keys = ON");
  const pending = (): SchemeSyncStatus => ({ phase: "pending", through: null, head: null, blocked: null, error: null, at: null });
  const status: Record<string, SchemeSyncStatus> = Object.fromEntries(followedSchemes(db, env).map((s) => [s, pending()]));
  let lastReport = "";
  let lastReportAt = 0;
  const wn = wordnet !== undefined ? wordnet : ((c) => (c ? { lookup: wordnetLookup(c), graph: c.graph } : null))(wordnetConfig(env));
  let wordnetError: string | null = null;
  const synsets = async () => {
    if (!wn) return;
    try {
      const n = await refreshSynsets(db, wn.lookup, wn.graph);
      if (n) console.error(`WordNet synsets: ${n} concept${n === 1 ? "" : "s"} updated`);
      wordnetError = null;
    } catch (error) {
      const message = `WordNet synsets failed (retrying next pass): ${(error as Error).message}`;
      if (wordnetError !== message) console.error(message);
      wordnetError = message;
    }
  };
  /** One scheme's pass. Says whether it changed the store, and whether the progress to report was reset. */
  const pass = async (scheme: string): Promise<{ changed: boolean; reset: boolean }> => {
    const own = (status[scheme] ??= pending());
    const say = (message: string, error: string) => {
      if (own.error !== error) console.error(message);
    };
    try {
      const result = await runTermSync({ db, client: target, sets, scheme });
      for (const line of result.lines) if (result.outcome !== "current") console.error(`${scheme} from terminology-mcp: ${line}`);
      if (result.outcome === "bootstrap-held") throw new Error(`the bootstrap is held: ${result.problems!.filter((p) => BLOCKING.has(p.code)).map((p) => p.reason).join("; ")}`);
      const held = result.outcome === "held" ? `${result.blocked!.code}: ${result.blocked!.reason}` : null;
      if (held) say(`${scheme} from terminology-mcp held at change ${result.blocked!.at} (${result.blocked!.code}): ${result.blocked!.reason}`, held);
      Object.assign(own, { phase: held ? "held" : "ok", through: result.through, head: result.head ?? null, blocked: result.blocked ?? null, error: held });
      const changed = result.outcome === "applied" || result.outcome === "bootstrapped" || (result.outcome === "held" && result.lines.length > 0);
      // Quotes tagged before the concept arrived get it now, rather than at the next import.
      const linked = changed ? resolvePendingTags(db) : 0;
      if (linked) console.error(`${scheme} from terminology-mcp: ${quotes(linked)} linked to concepts their tags name`);
      return { changed, reset: !!result.reset };
    } catch (error) {
      const message = (error as Error).message;
      say(`${scheme} from terminology-mcp failed (retrying): ${message}`, message);
      Object.assign(own, { phase: "error", error: message });
      return { changed: false, reset: false };
    } finally {
      own.at = new Date().toISOString();
    }
  };
  let reset = false;
  let reportError: string | null = null;
  const run = oneAtATime(async () => {
    try {
      let changed = false;
      for (const scheme of followedSchemes(db, env)) {
        // One dropped while this pass was under way.
        if (!followedSchemes(db, env).includes(scheme)) continue;
        const done = await pass(scheme);
        changed ||= done.changed;
        reset ||= done.reset;
      }
      if (changed) onApplied?.();
      await synsets();
      // A report while terminology-mcp is failing would say it's being followed when nothing was read.
      const progress = Object.values(status).every((s) => s.phase === "error") ? null : followedProgress(db, followedSchemes(db, env));
      if (!progress) return;
      const key = JSON.stringify(progress);
      if (key !== lastReport || Date.now() - lastReportAt >= HEARTBEAT_MS) {
        await reportProgress(target, { ...progress, reset });
        reset = false;
        lastReport = key;
        lastReportAt = Date.now();
      }
      reportError = null;
    } catch (error) {
      const message = `Progress to terminology-mcp failed (retrying): ${(error as Error).message}`;
      if (reportError !== message) console.error(message);
      reportError = message;
    }
  });
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  void run();
  const current = () => Object.fromEntries(followedSchemes(db, env).map((scheme) => [scheme, { ...(status[scheme] ?? pending()) }]));
  const follower: SchemeFollower = {
    async list() {
      const followed = current();
      let error: string | null = null;
      const there = await target.schemes().catch((e: unknown) => {
        error = (e as Error).message;
        return [];
      });
      const suits = (s: TermScheme) => s.hierarchy === "graph" && s.slugScope === "scheme";
      const choices = there.filter((s) => s.id in followed || suits(s)).map((s): SchemeChoice => ({
        id: s.id, label: s.label, description: s.description ?? "", terms: s.terms,
        followed: s.id in followed, configured: configured.includes(s.id), status: followed[s.id] ?? null,
      }));
      const label = db.prepare("SELECT label FROM schemes WHERE slug = ?").pluck();
      for (const [id, own] of Object.entries(followed)) {
        if (choices.some((c) => c.id === id)) continue;
        choices.push({ id, label: (label.get(id) as string | undefined) ?? id, description: "", terms: null, followed: true, configured: configured.includes(id), status: own });
      }
      return { schemes: choices.sort((a, b) => Number(b.followed) - Number(a.followed) || a.label.localeCompare(b.label)), error };
    },
    async follow(scheme) {
      if (followedSchemes(db, env).includes(scheme)) return;
      // A dry run first, so one that can't be brought is refused here, with why, instead of failing every minute.
      const result = await runTermSync({ db, client: target, sets, apply: false, scheme }).catch((error: unknown) => {
        if (error instanceof TerminologyError) throw new ToolError(error.message);
        throw error;
      });
      if (result.outcome === "bootstrap-held") throw new ToolError(result.problems!.filter((p) => BLOCKING.has(p.code)).map((p) => p.reason).join("; "));
      setAdded(db, scheme, true);
      status[scheme] = pending();
      void run();
    },
    unfollow(scheme) {
      if (configured.includes(scheme)) throw new ToolError(`${scheme} is followed by the server's settings (QUOTE_TERMS_SCHEMES), so it can't be stopped here.`);
      setAdded(db, scheme, false);
      delete status[scheme];
      void run();
    },
    followed() {
      const label = db.prepare("SELECT label FROM schemes WHERE slug = ?").pluck();
      return followedSchemes(db, env).map((id) => ({ id, label: (label.get(id) as string | undefined) ?? id }));
    },
    async propose(tags, scheme) {
      const followed = followedSchemes(db, env);
      if (!followed.includes(scheme)) throw new ToolError(`${scheme || "That"} isn't a scheme followed here.`);
      const proposed: string[] = [];
      const failed: { tag: string; reason: string }[] = [];
      for (const tag of tags) {
        // A tag written scheme:name says which scheme it's for.
        const named = followed.find((s) => tag.toLowerCase().startsWith(`${s}:`));
        try {
          await target.propose(proposal(db, tag, named ? { scheme: named, label: tag.slice(named.length + 1).trim() } : { scheme }));
          proposed.push(tag);
        } catch (error) {
          const refused = error instanceof TerminologyError ? error.body?.error : undefined;
          failed.push({ tag, reason: typeof refused === "string" ? refused : (error as Error).message });
          if (error instanceof TerminologyError && error.status === 0) break;
        }
      }
      if (proposed.length) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([run(), new Promise((resolve) => { timer = setTimeout(resolve, PROPOSED_WAIT_MS); })]);
        clearTimeout(timer);
      }
      return { proposed, failed };
    },
  };
  return {
    follower,
    status: () => {
      const now = overall(current());
      return reportError && now.phase === "ok" ? { ...now, phase: "error", error: reportError } : now;
    },
  };
}

// --- Proposals -----------------------------------------------------------------------------------

/**
 * A proposal to terminology-mcp for a tag that isn't a concept, with a quote that uses it as evidence
 * (POST /api/proposals, or its MCP propose_term tool). The quote is the first one with the tag that the public site
 * shows, or failing that the first, unless one is named. terminology-mcp shows evidence to its visitors, so a quote
 * the public site doesn't show is named by its number, without its words. So is a note, always: its words are the
 * owner's own. Retries with the same tag and scheme (human-work, unless one is named) return the term already proposed.
 */
export function proposal(db: DB, tag: string, o: { quote?: number; scheme?: string; label?: string; broader?: string; note?: string; altLabels?: string[] } = {}): Record<string, unknown> {
  const found = db.prepare(`SELECT q.id, q.text, (q.kind = 'quote' AND q.status != 'unparsed' AND ${HELD_SQL} IS NULL) AS shown
    FROM quote_tags t JOIN quotes q ON q.id = t.quote_id WHERE t.tag = ? COLLATE NOCASE AND t.concept_id IS NULL AND (? IS NULL OR q.id = ?) ORDER BY shown DESC, q.id LIMIT 1`)
    .get(tag, o.quote ?? null, o.quote ?? null) as { id: number; text: string; shown: number } | undefined;
  if (!found) {
    throw new Error(o.quote === undefined ? `No quote has the tag "${tag}" without a concept; worklist unresolved_tags lists them.`
      : `Quote ${o.quote} doesn't have the tag "${tag}" without a concept.`);
  }
  const words = found.text;
  const scheme = o.scheme ?? HOME_SCHEME;
  return {
    scheme, label: o.label ?? tag, ...(o.note ? { scopeNote: o.note } : {}), ...(o.altLabels?.length ? { altLabels: o.altLabels } : {}),
    ...(o.broader ? { broader: o.broader } : {}),
    evidence: { quote: found.id, ...(found.shown ? { text: words.length > 500 ? `${words.slice(0, 499)}…` : words } : {}), tag },
    proposer: SUBSCRIBER_ID, requestId: scheme === HOME_SCHEME ? `tag:${tag.toLowerCase()}` : `tag:${scheme}:${tag.toLowerCase()}`,
  };
}
