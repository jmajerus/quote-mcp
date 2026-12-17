import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { backfillProvenance } from "./provenance.js";
import { refreshSentences } from "./selection.js";

/**
 * The quote store: primary data, never rebuilt (back it up). Quotes are the records people edit; their
 * origins (a span on the old site, a Zotero note) are provenance kept with the raw HTML they came from.
 * A record's kind is "quote" (a passage) or "note" (your own words at a locator or about a whole work, kept
 * as its comment, with no quoted text); both share works, locators, tags, and history.
 * Works are what quotes cite, linked to a Zotero item where there is one. Concepts belong to named
 * schemes and are keyed by internal ids, so a scheme or concept can be renamed without touching quotes.
 * A scheme followed from terminology-mcp (src/terminology.ts) is its replica: each concept carries its
 * term's stable id, and the slugs it had before, so old links still resolve.
 * zotero_items mirrors the Zotero libraries the import reads, so a re-run fetches only what changed.
 */

export type DB = Database.Database;

export const SCHEMA_VERSION = 14;

/**
 * The quotes table. A locator is a printed page, a Kindle location, or, for a source with no printed pages (an
 * EPUB, a PDF converted from one), a place in its outline: a chapter ("chap. 7"), a section ("sec. 7.2",
 * "sec. Introduction"), or a paragraph ("para. 12"). docs/dev-briefs/unpaginated-locators.md §6.2.
 */
const QUOTES_TABLE = `CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'quote' CHECK (kind IN ('quote', 'note')),
  work_id INTEGER REFERENCES works(id), text TEXT NOT NULL, text_key TEXT NOT NULL,
  locator_kind TEXT NOT NULL DEFAULT 'none' CHECK (locator_kind IN ('page', 'kindle', 'chapter', 'section', 'paragraph', 'none')), locator TEXT, chapter_author TEXT,
  comment TEXT, attribution TEXT, source_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('transcribed', 'verified', 'unparsed')), grade TEXT, flags TEXT NOT NULL DEFAULT '[]',
  suspects TEXT NOT NULL DEFAULT '[]',
  -- Set once a person changes the quote: re-imports then leave it alone.
  edited INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, created_by TEXT, updated_at TEXT NOT NULL, updated_by TEXT,
  -- Who or what saved it (src/provenance.ts): JSON, written once and never changed.
  provenance TEXT,
  -- Whether a quote's words are a whole sentence (src/selection.ts), as JSON; NULL until checked, and again when its text or anchor changes.
  sentence TEXT
);`;

const QUOTE_COLUMNS = "id, kind, work_id, text, text_key, locator_kind, locator, chapter_author, comment, attribution, source_url, status, grade, flags, suspects, edited, created_at, created_by, updated_at, updated_by, provenance, sentence";

/**
 * A quote's sentence check goes stale when its text or its anchor's book text changes: these clear it, whatever the
 * writer, and refreshSentences fills it again. Made after migrate, since rebuilding the quotes table drops its triggers.
 */
const SENTENCE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS quotes_sentence_text AFTER UPDATE OF text ON quotes WHEN NEW.text IS NOT OLD.text
  BEGIN UPDATE quotes SET sentence = NULL WHERE id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS origins_sentence_insert AFTER INSERT ON quote_origins WHEN NEW.kind IN ('agent', 'corpus')
  BEGIN UPDATE quotes SET sentence = NULL WHERE id = NEW.quote_id; END;
CREATE TRIGGER IF NOT EXISTS origins_sentence_update AFTER UPDATE OF raw, quote_id ON quote_origins WHEN NEW.kind IN ('agent', 'corpus')
  BEGIN UPDATE quotes SET sentence = NULL WHERE id IN (NEW.quote_id, OLD.quote_id); END;
CREATE TRIGGER IF NOT EXISTS origins_sentence_delete AFTER DELETE ON quote_origins WHEN OLD.kind IN ('agent', 'corpus')
  BEGIN UPDATE quotes SET sentence = NULL WHERE id = OLD.quote_id; END;`;

/** One Calibre book from corpus-mcp's books feed, kept for the works add_quote made for books not in Zotero. */
const CALIBRE_BOOKS = `CREATE TABLE IF NOT EXISTS calibre_books (
  calibre_uuid TEXT PRIMARY KEY COLLATE NOCASE, book_id TEXT, data TEXT NOT NULL, fetched_at TEXT NOT NULL
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- 11: the Zotero items papers-mcp has indexed a PDF of (its GET /api/papers/items), which add_quote checks papers against (src/papers.ts).
CREATE TABLE IF NOT EXISTS paper_items (
  library TEXT NOT NULL, key TEXT NOT NULL COLLATE NOCASE, data TEXT NOT NULL, fetched_at TEXT NOT NULL, PRIMARY KEY (library, key)
);
-- 13: the readings readings-mcp has indexed (its GET /api/readings/items), with the Zotero item each is filed as ("same")
-- or is an excerpt of ("excerpt_of"), which add_quote checks readings against (src/readings.ts).
CREATE TABLE IF NOT EXISTS reading_items (
  reading_uuid TEXT PRIMARY KEY COLLATE NOCASE, zotero_library TEXT, zotero_key TEXT COLLATE NOCASE, relation TEXT, data TEXT NOT NULL, fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reading_items_zotero ON reading_items (zotero_library, zotero_key);
-- 14: readings-mcp's CSL item for each reading a work not yet in Zotero was quoted from (its GET /api/csl), which
-- cite_quote cites the work by until it's filed, as calibre_books is for a Calibre book (src/readings.ts).
CREATE TABLE IF NOT EXISTS reading_csl (reading_uuid TEXT PRIMARY KEY COLLATE NOCASE, data TEXT NOT NULL, fetched_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS schemes (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, label TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS concepts (
  id INTEGER PRIMARY KEY, scheme_id INTEGER NOT NULL REFERENCES schemes(id), slug TEXT NOT NULL, label TEXT NOT NULL,
  alt_labels TEXT NOT NULL DEFAULT '[]', definition TEXT, close_match TEXT, synset TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('provisional', 'confirmed', 'retired')),
  source TEXT, term_id TEXT, former_slugs TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (scheme_id, slug)
);
CREATE TABLE IF NOT EXISTS concept_relations (
  from_id INTEGER NOT NULL REFERENCES concepts(id), to_id INTEGER NOT NULL REFERENCES concepts(id),
  type TEXT NOT NULL CHECK (type IN ('broader', 'narrower', 'related', 'inverse')), PRIMARY KEY (from_id, to_id, type)
);

CREATE TABLE IF NOT EXISTS zotero_items (
  library TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, item_type TEXT NOT NULL, parent_key TEXT,
  deleted INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, PRIMARY KEY (library, key)
);
CREATE INDEX IF NOT EXISTS zotero_items_type ON zotero_items (library, item_type);

CREATE TABLE IF NOT EXISTS works (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, authors TEXT NOT NULL DEFAULT '[]', year TEXT, item_type TEXT, isbn TEXT, url TEXT,
  zotero_library TEXT, zotero_key TEXT,
  -- zotero: a Zotero item; ambiguous: several items could be it; unmatched: not in Zotero yet.
  match TEXT NOT NULL CHECK (match IN ('zotero', 'ambiguous', 'unmatched')), candidates TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (zotero_library, zotero_key)
);
-- Where a work was seen: a Drupal node, a Zotero item (in any library).
CREATE TABLE IF NOT EXISTS work_origins (kind TEXT NOT NULL, ref TEXT NOT NULL, work_id INTEGER NOT NULL REFERENCES works(id), PRIMARY KEY (kind, ref));

${QUOTES_TABLE}
CREATE INDEX IF NOT EXISTS quotes_text_key ON quotes (text_key);
CREATE INDEX IF NOT EXISTS quotes_work ON quotes (work_id);
CREATE TABLE IF NOT EXISTS quote_origins (
  kind TEXT NOT NULL, ref TEXT NOT NULL, quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  version TEXT, raw TEXT NOT NULL, imported_at TEXT NOT NULL, PRIMARY KEY (kind, ref)
);
CREATE TABLE IF NOT EXISTS quote_tags (
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, tag TEXT NOT NULL COLLATE NOCASE,
  concept_id INTEGER REFERENCES concepts(id), origin TEXT NOT NULL, PRIMARY KEY (quote_id, tag)
);
CREATE TABLE IF NOT EXISTS quote_kwic (
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, phrase TEXT NOT NULL, tag TEXT NOT NULL,
  concept_id INTEGER REFERENCES concepts(id), PRIMARY KEY (quote_id, phrase, tag)
);
-- A change to a quote's text, locator, or chapter author that an agent proposed and a person accepts or rejects.
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY, quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  change TEXT NOT NULL, before TEXT NOT NULL,     -- JSON: the fields proposed, and what they were then
  rationale TEXT NOT NULL, evidence TEXT, proposer TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  reviewer TEXT, review_note TEXT, created_at TEXT NOT NULL, reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS proposals_status ON proposals (status, quote_id);
-- Tags taken off a quote, so a re-import doesn't put back one its source still has.
CREATE TABLE IF NOT EXISTS tag_removals (
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, tag TEXT NOT NULL COLLATE NOCASE,
  by TEXT, at TEXT NOT NULL, reason TEXT, PRIMARY KEY (quote_id, tag)
);
-- Every change to a quote. No foreign key, so a deleted quote keeps its history.
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY, quote_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL, before TEXT, after TEXT, actor TEXT, reason TEXT
);
CREATE INDEX IF NOT EXISTS history_quote ON history (quote_id);

-- terminology-mcp's concept sets for the scheme, a replica kept by the subscriber (src/terminology.ts). A set
-- names its terms by id, so a concept's new slug needs nothing here; former_slugs is kept here, since
-- terminology-mcp keeps none for sets.
CREATE TABLE IF NOT EXISTS concept_sets (
  id TEXT PRIMARY KEY, scheme TEXT NOT NULL, slug TEXT NOT NULL, label TEXT NOT NULL, description TEXT, kind TEXT NOT NULL DEFAULT 'theme',
  ordered INTEGER NOT NULL DEFAULT 0, members TEXT NOT NULL DEFAULT '[]', recipe TEXT, former_slugs TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL
);

-- Rebuilt from quotes after every import; rowid is the quote id.
CREATE VIRTUAL TABLE IF NOT EXISTS quotes_fts USING fts5(text, comment, tags, tokenize = 'porter unicode61');

-- An old Biblio citekey (Ryan1991), the Better BibTeX citekey it names, and the Zotero item that
-- citekey was on, so a later Better BibTeX refresh of that item is followed.
CREATE TABLE IF NOT EXISTS citekey_aliases (
  biblio_key TEXT PRIMARY KEY COLLATE NOCASE, citekey TEXT NOT NULL, zotero_library TEXT, zotero_key TEXT
);

-- A word the OCR list doesn't have that a person has accepted as real, so it isn't flagged again.
CREATE TABLE IF NOT EXISTS ocr_words (
  word TEXT PRIMARY KEY COLLATE NOCASE, accepted_by TEXT NOT NULL, accepted_at TEXT NOT NULL
);

-- corpus-mcp's record of each Calibre book a work here came from (its citekey, or the one it proposes), as
-- add_quote and the import last saw it: cite_quote cites a work not in Zotero yet by it.
${CALIBRE_BOOKS}
`;

export function openDb(path = process.env.QUOTE_DB ?? "data/quotes.db"): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const version = Number(db.pragma("user_version", { simple: true }));
  if (version > SCHEMA_VERSION) throw new Error(`${path} has schema ${version}; this build knows ${SCHEMA_VERSION}.`);
  db.exec(SCHEMA);
  migrate(db);
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
  return db;
}

/**
 * The store as it is, for a run that will roll back: unlike openDb it creates and migrates nothing, so it refuses a
 * store that's missing or not at this build's schema.
 */
export function openExisting(path = process.env.QUOTE_DB ?? "data/quotes.db"): DB {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("busy_timeout = 30000");
  db.pragma("foreign_keys = ON");
  const version = Number(db.pragma("user_version", { simple: true }));
  if (version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`${path} has schema ${version}; this build needs ${SCHEMA_VERSION}. Run migrate first.`);
  }
  return db;
}

/** Brings a store made by an earlier schema up to date; a new store already has everything. */
function migrate(db: DB): void {
  const columns = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  // 2: notes beside quotes.
  if (!columns("quotes").has("kind")) db.exec("ALTER TABLE quotes ADD COLUMN kind TEXT NOT NULL DEFAULT 'quote' CHECK (kind IN ('quote', 'note'))");
  // 3: concepts followed from terminology-mcp.
  const concepts = columns("concepts");
  if (!concepts.has("term_id")) db.exec("ALTER TABLE concepts ADD COLUMN term_id TEXT");
  if (!concepts.has("former_slugs")) db.exec("ALTER TABLE concepts ADD COLUMN former_slugs TEXT NOT NULL DEFAULT '[]'");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS concepts_term ON concepts (term_id)");
  // 4: proposals and tag removals, which SCHEMA creates.
  // The citekey alias remembers which Zotero item it named, once that item is known.
  const aliases = columns("citekey_aliases");
  if (!aliases.has("zotero_library")) db.exec("ALTER TABLE citekey_aliases ADD COLUMN zotero_library TEXT");
  if (!aliases.has("zotero_key")) db.exec("ALTER TABLE citekey_aliases ADD COLUMN zotero_key TEXT");
  // 6: words a person has accepted, so the OCR check stops flagging them. The server opens the store
  // without migrating, so this has to land before that build is served.
  db.exec("CREATE TABLE IF NOT EXISTS ocr_words (word TEXT PRIMARY KEY COLLATE NOCASE, accepted_by TEXT NOT NULL, accepted_at TEXT NOT NULL)");
  // 7: an EPUB quote's chapter as its locator, and corpus-mcp's record of the Calibre books works came from.
  // SQLite can't change a CHECK in place, so the quotes table is copied into one that allows the chapter kind.
  db.exec(CALIBRE_BOOKS);
  const quotesSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quotes'").pluck().get() as string;
  // 8: a provenance stamp on each quote, added first since the copy below takes it; those saved before are
  // stamped from their origins, marked inferred.
  if (!columns("quotes").has("provenance")) db.exec("ALTER TABLE quotes ADD COLUMN provenance TEXT");
  // 10: each quote's sentence check, added before the copy below too, which takes it.
  if (!columns("quotes").has("sentence")) db.exec("ALTER TABLE quotes ADD COLUMN sentence TEXT");
  // 12: section and paragraph locators, for sources with no printed pages; the same copy allows them.
  if (!quotesSql.includes("'paragraph'")) rebuildQuotes(db);
  backfillProvenance(db);
  // 9: each concept's WordNet synset, as the WordNet server describes its link (src/wordnet.ts); the term sync fills it.
  if (!columns("concepts").has("synset")) db.exec("ALTER TABLE concepts ADD COLUMN synset TEXT");
  // 10: the triggers that clear a stale sentence check, and the check for quotes that haven't one.
  db.exec(SENTENCE_TRIGGERS);
  // The sentence check also keeps a first word that refers back (src/selection.ts refersBack); when one was made before that, all are made again.
  const before = db.prepare("SELECT 1 FROM quotes WHERE sentence IS NOT NULL AND json_type(sentence, '$.refers_back') IS NULL LIMIT 1").get();
  refreshSentences(db, { all: before !== undefined });
}

/**
 * Copies the quotes table into one made by this build's QUOTES_TABLE, as SQLite's ALTER TABLE documentation
 * describes: foreign keys off, so dropping the old table cascades nothing; the tables that reference quotes
 * name it again once the copy is renamed; then the keys are checked before the copy is kept.
 */
function rebuildQuotes(db: DB): void {
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      // The sentence triggers name the quotes table, which is dropped for a moment; migrate makes them again after.
      for (const name of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%sentence%'").pluck().all()) db.exec(`DROP TRIGGER ${name as string}`);
      db.exec(QUOTES_TABLE.replace("CREATE TABLE IF NOT EXISTS quotes (", "CREATE TABLE quotes_rebuilt ("));
      db.exec(`INSERT INTO quotes_rebuilt (${QUOTE_COLUMNS}) SELECT ${QUOTE_COLUMNS} FROM quotes`);
      db.exec("DROP TABLE quotes");
      db.exec("ALTER TABLE quotes_rebuilt RENAME TO quotes");
      db.exec("CREATE INDEX IF NOT EXISTS quotes_text_key ON quotes (text_key); CREATE INDEX IF NOT EXISTS quotes_work ON quotes (work_id);");
      const broken = db.pragma("foreign_key_check") as unknown[];
      if (broken.length) throw new Error(`Rebuilding the quotes table broke ${broken.length} foreign keys; nothing was changed.`);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

/**
 * A new quote's id, for an INSERT's id column: past every id used before, a deleted quote's included (its history
 * keeps it), so an id in a draft's marker, a citation, or corpus-mcp's anchor log never comes to name another quote.
 */
export const NEXT_QUOTE_ID = "(SELECT MAX(COALESCE((SELECT MAX(id) FROM quotes), 0), COALESCE((SELECT MAX(quote_id) FROM history), 0)) + 1)";

export function getMeta(db: DB, key: string): string | undefined {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

export function setMeta(db: DB, key: string, value: string): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

export const now = () => new Date().toISOString();
