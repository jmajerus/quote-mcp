import type { DB } from "./db.js";

/** What terminology-mcp's graph import calls a concept from this store. */
const conceptIri = (scheme: string, slug: string) => `urn:quote-mcp:concept:${encodeURIComponent(scheme)}:${encodeURIComponent(slug)}`;

/**
 * Everything in the store as one JSON document: schemes, concepts and their relations, works, and quotes
 * with their tags, keyword-in-context marks, and origins (raw source HTML included). A backup a person
 * or another program can read without SQLite.
 *
 * A relation names its ends by the concepts' `key`, since two schemes can share a slug. terminology-mcp's graph
 * import takes one scheme at a time and refuses a file whose `relations` cross out of it, so those that join two
 * schemes are listed apart, in `cross_scheme_relations`, which it doesn't read.
 */
export function exportAll(db: DB) {
  const json = (v: string | null) => (v ? JSON.parse(v) : null);
  const schemes = db.prepare("SELECT id, slug, label, description FROM schemes ORDER BY slug").all();
  const concepts = (db.prepare(`SELECT c.id, s.slug AS scheme, c.slug, c.label, c.alt_labels, c.definition, c.close_match, c.status, c.source
    FROM concepts c JOIN schemes s ON s.id = c.scheme_id ORDER BY s.slug, c.slug`).all() as { scheme: string; slug: string; alt_labels: string }[])
    .map((c) => ({ ...c, key: conceptIri(c.scheme, c.slug), alt_labels: json(c.alt_labels) }));
  const edges = db.prepare(`SELECT sa.slug AS from_scheme, a.slug AS from_slug, sb.slug AS to_scheme, b.slug AS to_slug, r.type FROM concept_relations r
    JOIN concepts a ON a.id = r.from_id JOIN concepts b ON b.id = r.to_id JOIN schemes sa ON sa.id = a.scheme_id JOIN schemes sb ON sb.id = b.scheme_id
    ORDER BY sa.slug, a.slug, sb.slug, b.slug, r.type`).all() as { from_scheme: string; from_slug: string; to_scheme: string; to_slug: string; type: string }[];
  const written = (crossing: boolean) => edges.filter((e) => (e.from_scheme !== e.to_scheme) === crossing)
    .map((e) => ({ from: conceptIri(e.from_scheme, e.from_slug), to: conceptIri(e.to_scheme, e.to_slug), type: e.type }));
  const relations = written(false), cross_scheme_relations = written(true);
  const works = (db.prepare("SELECT * FROM works ORDER BY id").all() as Record<string, unknown>[])
    .map((w) => ({ ...w, authors: json(w.authors as string), candidates: json(w.candidates as string | null) }));
  const tags = db.prepare(`SELECT t.tag, s.slug AS scheme, c.slug AS concept, t.origin FROM quote_tags t LEFT JOIN concepts c ON c.id = t.concept_id
    LEFT JOIN schemes s ON s.id = c.scheme_id WHERE t.quote_id = ? ORDER BY t.tag`);
  const kwic = db.prepare(`SELECT k.phrase, k.tag, s.slug AS scheme, c.slug AS concept FROM quote_kwic k LEFT JOIN concepts c ON c.id = k.concept_id
    LEFT JOIN schemes s ON s.id = c.scheme_id WHERE k.quote_id = ?`);
  const origins = db.prepare("SELECT kind, ref, version, raw, imported_at FROM quote_origins WHERE quote_id = ? ORDER BY kind, ref");
  const quotes = (db.prepare("SELECT * FROM quotes ORDER BY id").all() as Record<string, unknown>[]).map((q) => ({
    ...q, flags: json(q.flags as string), suspects: json(q.suspects as string), edited: Boolean(q.edited),
    tags: tags.all(q.id), kwic: kwic.all(q.id), origins: origins.all(q.id),
  }));
  return { format: "quote-mcp-export/1", exported_at: new Date().toISOString(), schemes, concepts, relations, cross_scheme_relations, works, quotes };
}
