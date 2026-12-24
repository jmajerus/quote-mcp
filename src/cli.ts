import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { refreshSynsets, wordnetConfig, wordnetLookup } from "./wordnet.js";
import Database from "better-sqlite3";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUSINESS_AND_LITERATURE, addAuthors, authorFills, mirrorItems } from "./authors.js";
import { canonicalizeCitekeys, loadBiblioCatalogue } from "./bibkeys.js";
import { corpusClient, corpusConfig, fillChapterLocators, fillPageLocators, fillPlaceLocators, followAnchors, followReadingAliases, followReadingMatches, importCorpusQuotes, refreshCalibreBooks, retryAnchors, storeWriter, zoteroRefresher } from "./capture.js";
import { holdingsConfig } from "./holdings-worklist.js";
import { papersClient, papersConfig, refreshPaperItems } from "./papers.js";
import { readingsClient, readingsConfig, refreshReadingCsl, refreshReadingItems } from "./readings.js";
import { SCHEMA_VERSION, openDb, openExisting } from "./db.js";
import { reviewProposal } from "./edits.js";
import { ToolError } from "./common.js";
import { listProposals, openReadOnly } from "./queries.js";
import { servePublic, serveHttp, serveStdio } from "./server.js";
import { exportAll } from "./export.js";
import { runImport, resolvePendingTags } from "./import.js";
import { loadDictionary } from "./ocr.js";
import { loadCollections, loadIntro, loadSiteSettings } from "./intro.js";
import { LEVELS, type Level } from "./public.js";
import { snapshotReader, snapshotSite } from "./published-sqlite.js";
import { d1ConfigFrom, d1Http } from "./d1-http.js";
import { openReplicaState, pending, startDrain, tick } from "./drain.js";
import { replicaScript } from "./replica.js";
import { type ConceptSet, listSets, loadSets } from "./sets.js";
import { configReport, publicPort, siteSetting } from "./settings.js";
import { rematchWorks } from "./rematch.js";
import { HELD_SQL, promote, publicChooser } from "./selection.js";
import { repairQuotes, repairReport } from "./repair.js";
import { AUDIT_KINDS, type AuditKind, auditOf, auditStore } from "./audit.js";
import { importer, snapshotRebuilder } from "./rebuild.js";
import { takeLock } from "./lock.js";
import { type SnapshotOptions, buildSnapshot, readMapsFile } from "./snapshot.js";
import { syncLibrary } from "./sync.js";
import { acceptHeldChange, clearCursor, followedProgress, followedSchemes, proposal, readCursor, reportProgress, runTermSync, startTermSync, terminologyClient, terminologyConfig } from "./terminology.js";
import { ZoteroClient, zoteroConfig } from "./zotero.js";

/**
 *   quote-mcp import [--no-zotero]
 *       Syncs the Zotero mirror (QUOTE_ZOTERO_LIBRARY plus QUOTE_ZOTERO_SOURCES) and imports quote notes. Safe to
 *       run again; a timer runs it to pick up new notes typed into Zotero.
 *   quote-mcp rematch [--dry-run]
 *       Matches works to Zotero from the store: those not matched yet, and those whose item has gone. Reads no source
 *       but Zotero. The dry run lists what would move, and saves nothing.
 *   quote-mcp audit [--kind <kind>] [--id <n>] [--json]
 *       Compares typed quotes with their stored raw, and changes nothing. --id shows one side by side.
 *   quote-mcp authors [--apply]   One time: adds authors from the retired site's catalogue to Zotero items in the Business and
 *                                 Literature collections that have none. Prints the plan; --apply writes it.
 *   quote-mcp repair [--dry-run] [--id <n>] [--json]
 *       Repairs typed quotes from their stored raw where the reading is clean, and lists the rest for a person.
 *       --id applies the reading to one record, even a flagged one, unless it's edited or verified.
 *   quote-mcp migrate [--backup <file>] Brings the store up to this build's schema (the server opens it read-only);
 *                                       with --backup, copies it to <file> first when its schema will change, so
 *                                       a deploy that rolls back can put back a store the previous build opens.
 *   quote-mcp locators [--apply] [--id 844,845]
 *                                       EPUB quotes saved with no locator get their chapter ("chap. 7.2") from the section
 *                                       corpus-mcp found them in, and verified quotes whose page isn't the printed page
 *                                       corpus-mcp finds them on now get that page. Prints the plan; --apply writes it.
 *   quote-mcp export [--out file]      Everything as JSON (stdout by default).
 *   quote-mcp take-corpus-quotes [--skip 2,…] [--dry-run]
 *                                       Takes over corpus-mcp's own saved quotes, once: each is checked against
 *                                       its book again, saved with origin corpus, and its anchor posted. Prints
 *                                       corpus-mcp's id and the new one for each; a re-run skips those taken.
 *   quote-mcp proposals [--accept <n> | --reject <n>] [--note "…"] [--status accepted|rejected]
 *                                       Agents' proposed changes to a quote's text, locator, or chapter author:
 *                                       the pending ones, or accept or reject one (accepting applies it as your
 *                                       edit, recorded under your login).
 *   quote-mcp promote [<id>,…] [--undo] [--reason "…"]
 *                                       Records the public site holds back until a person chooses them: those a generative
 *                                       agent saved, and parts of sentences no person saved (docs/public-site.md). Without
 *                                       ids it lists them; with ids it promotes them, under your login, and republishes;
 *                                       --undo takes a promotion back.
 *   quote-mcp backup [--dir data/backups] [--keep 14]
 *   quote-mcp stats
 *   quote-mcp config                    Each setting, where it came from, and what each feature still needs.
 *   quote-mcp serve                     MCP over HTTP at /mcp, the admin pages, the JSON API at /api, the
 *                                       concept map at /map/ (QUOTE_HOST, QUOTE_PORT, QUOTE_MAP_DIR); and, with
 *                                       QUOTE_PUBLIC_PORT set, a preview of the public site on that port.
 *   quote-mcp publish --dry-run        (--if-public: nothing when the site isn't public) Builds the public snapshot (QUOTE_SNAPSHOT, by default public.db beside
 *                                       the store), which the preview reads; an import also builds it.
 *   quote-mcp publish --sql <file>     The same, and a SQL file that loads it into a local D1 for the Worker.
 *   quote-mcp publish                  Builds it and ships what changed to its replica in D1 (as the server's
 *                                       drain does every 15 seconds); --status shows the queue.
 *   quote-mcp terms                     Follows terminology-mcp's schemes (TERMINOLOGY_BASE; QUOTE_TERMS_SCHEMES and /admin/schemes; --scheme
 *                                       <slug> for one of them): a dry run of what the next pass would apply and
 *                                       where it would stop. --apply applies it and reports
 *                                       progress (the server does this every minute when QUOTE_TERMS_SYNC=on);
 *                                       --accept <n> [--repoint <slug>] marks held change n as handled by hand;
 *                                       --rebootstrap forgets the cursor; --status shows it. --apply also fetches the
 *                                       WordNet synset of each concept whose link is new or changed (WORDNET_SPARQL).
 *   quote-mcp propose <tag> [--scheme <slug>] [--quote <id>] [--label …] [--broader <slug>] [--note …] [--alt a,b] [--send]
 *                                       Proposes a tag that isn't a concept to terminology-mcp, with a quote as evidence;
 *                                       without --send it prints the proposal.
 *   quote-mcp stdio                     MCP over stdio, for local clients and tests.
 */

const argv = process.argv.slice(3);
const flag = (name: string) => argv.includes(name);
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const say = (text: string) => process.stderr.write(text);

/** Stops on a flag a command doesn't take, before it touches anything: a flag ignored can turn a dry run into a real one. */
function onlyFlags(command: string, allowed: string[], removed: Record<string, string> = {}) {
  for (const arg of argv) {
    if (!arg.startsWith("-") || allowed.includes(arg)) continue;
    throw new Error(`${command} doesn't take ${arg}${removed[arg] ? `: ${removed[arg]}` : ""}. Nothing was done.`);
  }
}

/** The libraries quotes come from: the primary one first, then QUOTE_ZOTERO_SOURCES. */
const zoteroSources = (primary: string) => [...new Set([primary, ...(process.env.QUOTE_ZOTERO_SOURCES ?? "").split(",").map((s) => s.trim()).filter(Boolean)])];

/** How long an import waits for another: the timer's, one asked for (POST /api/import), or one run by hand. */
const IMPORT_WAIT_MS = 10 * 60_000;

async function importCommand() {
  onlyFlags("import", ["--no-zotero"], { "--no-drupal": "the old site's import is gone, so an import reads only Zotero notes", "--dry-run": "use rematch --dry-run to see what would move" });
  const db = openDb();
  const release = takeLock(`${process.env.QUOTE_DB ?? "data/quotes.db"}.import.lock`, IMPORT_WAIT_MS, `Another import has been running for ${IMPORT_WAIT_MS / 60_000} minutes.`);
  try {
    await importAll(db);
  } finally {
    release();
  }
}

async function importAll(db: ReturnType<typeof openDb>) {
  const config = zoteroConfig();
  const sources = zoteroSources(config.library);
  if (!flag("--no-zotero")) {
    for (const library of sources) {
      const r = await syncLibrary(db, new ZoteroClient({ ...config, library }, (t) => say(`\n${t}`)), library, say);
      say(`${library}: ${r.changed} changed, ${r.deleted} deleted, now at version ${r.version}.\n`);
    }
  }
  let dictionary: Set<string> | undefined;
  try {
    dictionary = loadDictionary();
  } catch (error) {
    say(`No word list (${(error as Error).message}); the OCR check is skipped.\n`);
  }
  const s = runImport(db, { primary: config.library, sources, dictionary });
  const counts = db.prepare("SELECT kind, status, COUNT(*) AS n FROM quotes GROUP BY kind, status ORDER BY kind DESC, status").all() as { kind: string; status: string; n: number }[];
  console.log([
    `Quotes: ${s.quotes.added} added, ${s.quotes.merged} merged from a second source, ${s.quotes.updated} re-imported, ${s.quotes.unchanged} unchanged, ${s.quotes.keptEdited} edited or checked against a book and left alone.`,
    `In the store: ${counts.map((c) => (c.kind === "note" ? `${c.n} notes` : `${c.n} ${c.status}`)).join(", ")}; ${s.ocrSuspects} with suspect words.`,
    `Works with quotes: ${Object.entries(s.works).map(([k, n]) => `${n} ${k}`).join(", ")}.`,
    `Skipped: ${Object.entries(s.skipped).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing"}.`,
    `Tags not in a concept scheme: ${s.unresolvedTags.length}${s.unresolvedTags.length ? ` (${s.unresolvedTags.slice(0, 25).map(([t, n]) => `${t} ${n}`).join(", ")}${s.unresolvedTags.length > 25 ? ", …" : ""})` : ""}.`,
  ].join("\n"));
  for (const a of s.absorbed) console.log(`Work ${a.from} (${a.title}) now resolves to work ${a.into}, where its quotes went.`);
  const corrections = (from: string, list: typeof s.corrected) => {
    for (const c of list) console.log(`Work ${c.work} (${c.title}): ${c.changed.join(", ")} brought up to date from ${from}.`);
  };
  corrections("Zotero", s.corrected);
  for (const m of s.merged) {
    console.log(`Work ${m.work} (${m.title}): Zotero merged ${m.from.slice(7)} into ${m.to.slice(7)}, so ${m.quotes ? `its ${m.quotes} quote${m.quotes === 1 ? "" : "s"} moved to work ${m.into}` : `it now names work ${m.into}, where its quotes went`}, and quote:${m.work} still resolves.`);
  }  const corpus = corpusConfig();
  if (corpus) {
    try {
      const client = corpusClient(corpus);
      const a = await retryAnchors(db, client);
      if (a.tried) console.log(`Anchors posted again to corpus-mcp: ${a.stored} of ${a.tried}.`);
      const f = await followAnchors(db, client);
      if (f.read) console.log(`Anchor changes from corpus-mcp: ${f.read} (changes ${f.from}–${f.to}); ${f.lost} no longer found, ${f.found} found again, ${f.updated} anchors updated, ${f.relabelled} pages relabelled.`);
    } catch (error) {
      say(`Anchors not followed: ${(error as Error).message}\n`);
    }
    try {
      const b = await refreshCalibreBooks(db, corpusClient(corpus));
      if (b.updated) console.log(`Calibre books from corpus-mcp's feed: ${b.updated} of ${b.books} changed (citekeys and Zotero matches cite_quote uses).`);
      for (const f of b.folded) console.log(`Work ${f.work} (${f.title}) is filed in Zotero now: its ${f.quotes} quote${f.quotes === 1 ? "" : "s"} moved to work ${f.into} (${f.to}), and quote:${f.work} still resolves.`);
      corrections("Calibre", b.corrected);
    } catch (error) {
      say(`Calibre books not refreshed: ${(error as Error).message}\n`);
    }
  }
  const papers = papersConfig();
  if (papers) {
    const client = papersClient(papers);
    // The items feed apart from the anchors, as corpus-mcp's books feed is: one failing doesn't hold up the other.
    try {
      const p = await refreshPaperItems(db, client);
      if (!p.unchanged) console.log(`Papers with a PDF in papers-mcp: ${p.items}.`);
    } catch (error) {
      say(`papers-mcp's items not refreshed: ${(error as Error).message}\n`);
    }
    try {
      const a = await retryAnchors(db, client);
      if (a.tried) console.log(`Anchors posted again to papers-mcp: ${a.stored} of ${a.tried}.`);
      const f = await followAnchors(db, client);
      if (f.read) console.log(`Anchor changes from papers-mcp: ${f.read} (changes ${f.from}–${f.to}); ${f.lost} no longer found, ${f.found} found again, ${f.updated} anchors updated, ${f.relabelled} pages relabelled.`);
    } catch (error) {
      say(`papers-mcp's anchors not followed: ${(error as Error).message}\n`);
    }
  }
  const readings = readingsConfig();
  if (readings) {
    const client = readingsClient(readings);
    // The items feed apart from the anchors, as papers-mcp's is. Readings filed since are folded in whether or not the
    // feed changed: the Zotero item may reach the mirror a sync after readings-mcp linked it.
    try {
      const r = await refreshReadingItems(db, client);
      if (!r.unchanged) console.log(`Readings in readings-mcp: ${r.items}.`);
    } catch (error) {
      say(`readings-mcp's items not refreshed: ${(error as Error).message}\n`);
    }
    for (const f of followReadingAliases(db)) console.log(`Work ${f.work} (${f.title}) was a reading readings-mcp merged into another: its ${f.quotes} quote${f.quotes === 1 ? "" : "s"} moved to work ${f.into}, and quote:${f.work} still resolves.`);
    for (const f of followReadingMatches(db)) console.log(`Work ${f.work} (${f.title}) is a reading filed in Zotero now: its ${f.quotes} quote${f.quotes === 1 ? "" : "s"} moved to work ${f.into} (${f.to}), and quote:${f.work} still resolves.`);
    // The CSL items cite_quote cites unfiled readings by: corrected metadata, a citekey pinned since.
    try {
      const c = await refreshReadingCsl(db, client);
      for (const f of c.failed) say(`readings-mcp's CSL for ${f}\n`);
    } catch (error) {
      say(`readings-mcp's CSL items not refreshed: ${(error as Error).message}\n`);
    }
    try {
      const a = await retryAnchors(db, client);
      if (a.tried) console.log(`Anchors posted again to readings-mcp: ${a.stored} of ${a.tried}.`);
      const f = await followAnchors(db, client);
      if (f.read) console.log(`Anchor changes from readings-mcp: ${f.read} (changes ${f.from}–${f.to}); ${f.lost} no longer found, ${f.found} found again, ${f.updated} anchors updated, ${f.relabelled} places changed.`);
    } catch (error) {
      say(`readings-mcp's anchors not followed: ${(error as Error).message}\n`);
    }
  }
  const publish = snapshotOptions();
  if (publish) console.log(snapshotLine(buildSnapshot(db, publish, snapshotFile())));
}

/** add_quote's writes: a writable connection to the store, corpus-mcp, papers-mcp, and readings-mcp to check quotes against, and the primary library. */
function capture() {
  const corpus = corpusConfig();
  const papers = papersConfig();
  const readings = readingsConfig();
  const writer = storeWriter(process.env.QUOTE_DB ?? "data/quotes.db");
  return { writer, corpus: corpus ? corpusClient(corpus) : null, papers: papers ? papersClient(papers) : null, readings: readings ? readingsClient(readings) : null, primary: process.env.QUOTE_ZOTERO_LIBRARY || null, refreshZotero: zoteroRefresher(writer) };
}

function exportCommand() {
  const text = JSON.stringify(exportAll(openDb()), null, 2);
  const out = option("--out");
  if (out) writeFileSync(out, text);
  else console.log(text);
}

async function backupCommand() {
  // Beside the store, wherever it is: a path relative to where the command is run from fails on the server.
  const dir = option("--dir") ?? join(dirname(process.env.QUOTE_DB ?? "data/quotes.db"), "backups");
  const keep = Number(option("--keep") ?? 14);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `quotes-${new Date().toISOString().slice(0, 10)}.db`);
  await openDb().backup(file);
  const old = readdirSync(dir).filter((f) => /^quotes-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(dir, f));
  console.log(`Backed up to ${file}${old.length ? `; removed ${old.length} older` : ""}.`);
}

function statsCommand() {
  const db = openDb();
  const one = (sql: string) => db.prepare(sql).all();
  console.log(JSON.stringify({
    quotes: one("SELECT kind, status, grade, COUNT(*) AS n FROM quotes GROUP BY kind, status, grade"),
    origins: one("SELECT kind, COUNT(*) AS n FROM quote_origins GROUP BY kind"),
    works: one("SELECT match, COUNT(*) AS n FROM works GROUP BY match"),
    concepts: one("SELECT s.slug AS scheme, COUNT(c.id) AS n FROM schemes s LEFT JOIN concepts c ON c.scheme_id = s.id GROUP BY s.slug"),
    // The Zotero mirror, by library: the version the next import carries on from, and what it holds.
    zotero: one(`SELECT z.library, (SELECT value FROM meta WHERE key = 'zotero_version:' || z.library) AS version,
      SUM(z.deleted = 0) AS items, SUM(z.deleted = 0 AND z.item_type = 'note') AS notes, SUM(z.deleted = 1) AS deleted
      FROM zotero_items z GROUP BY z.library`),
  }, null, 2));
}

/** A file in the checkout's vocab/ folder (one level up from src/ and dist/). */
const vocab = (name: string) => fileURLToPath(new URL(`../vocab/${name}`, import.meta.url));

/** The concept sets: QUOTE_SETS, or the checkout's vocab/sets.json when there is one. */
function sets(): ConceptSet[] {
  if (process.env.QUOTE_SETS) return loadSets(process.env.QUOTE_SETS);
  return existsSync(vocab("sets.json")) ? loadSets(vocab("sets.json")) : [];
}

/** The front page's file, whose settings header holds the public site's choices: QUOTE_INTRO, or vocab/site.md. */
const introFile = () => process.env.QUOTE_INTRO || vocab("site.md");
/** The public Worker's wrangler config, for D1's database id. */
const wranglerFile = () => fileURLToPath(new URL("../worker/wrangler.jsonc", import.meta.url));

/** What the public snapshot holds: QUOTE_PUBLIC, or `public:` in vocab/site.md; none by default. */
function level(): Level {
  const value = siteSetting("QUOTE_PUBLIC", process.env, loadSiteSettings(introFile())) as Level;
  if (!LEVELS.includes(value)) throw new Error(`The public site's level is "${value}"; it should be ${LEVELS.join(", ")} (QUOTE_PUBLIC, or public: in vocab/site.md).`);
  return value;
}

/** The public holdings site's base URL, without a trailing slash, or null when it's unset; an error when it isn't an http(s) URL. */
function holdingsBase(value: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    url = new URL("invalid:");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash) throw new Error(`The holdings setting is "${value}"; it should be the holdings site's URL (QUOTE_PUBLIC_HOLDINGS, or holdings: in vocab/site.md).`);
  return url.href.replace(/\/+$/, "");
}

/** The public snapshot's file: QUOTE_SNAPSHOT, or public.db beside the store. */
const snapshotFile = () => process.env.QUOTE_SNAPSHOT || join(dirname(process.env.QUOTE_DB ?? "data/quotes.db"), "public.db");
/** The replica's queue and what's been shipped to D1: replica.db beside the snapshot. */
const replicaStateFile = () => join(dirname(snapshotFile()), "replica.db");

/**
 * What goes into the public snapshot, or null when the level is none: the level, the notes setting
 * (QUOTE_PUBLIC_NOTES, or notes: in vocab/site.md), the introduction and each collection's in
 * collections/<scheme>.md beside it, the concept sets, and the maps in QUOTE_MAP_DIR's maps.json.
 */
function snapshotOptions(): SnapshotOptions | null {
  const public_ = level();
  if (public_ === "none") return null;
  const intro = introFile();
  const notes = siteSetting("QUOTE_PUBLIC_NOTES", process.env, loadSiteSettings(intro));
  if (notes !== "none" && notes !== "all") throw new Error(`The notes setting is "${notes}"; it should be none or all (QUOTE_PUBLIC_NOTES, or notes: in vocab/site.md).`);
  return { level: public_, notes: notes === "all", intro: loadIntro(intro), collections: loadCollections(join(dirname(intro), "collections")),
    sets: sets(), maps: readMapsFile(process.env.QUOTE_MAP_DIR || undefined), library: process.env.QUOTE_ZOTERO_LIBRARY || null,
    holdings: holdingsBase(siteSetting("QUOTE_PUBLIC_HOLDINGS", process.env, loadSiteSettings(intro))) };
}

const snapshotLine = (s: ReturnType<typeof buildSnapshot>) =>
  `Public snapshot (${s.level}): ${s.records} records, ${s.works} works, ${s.concepts} concepts, ${s.sets} sets, ${s.maps} maps, written to ${s.file} (${s.hash.slice(0, 12)}).`;

/**
 * Builds the public snapshot and ships what changed to its replica in D1 (the server's drain does the
 * same every 15 seconds). --dry-run only builds it, for the preview; --sql <file> also writes it as a SQL
 * file that loads a replica from scratch (for a local D1 under `wrangler dev`); --status shows the queue.
 */
async function publishCommand() {
  if (flag("--status")) {
    const state = openReplicaState(replicaStateFile());
    console.log(JSON.stringify({ d1: d1ConfigFrom(process.env, wranglerFile()) ? "configured" : "not configured", ...pending(state),
      snapshot: state.prepare("SELECT value FROM state WHERE key = 'snapshot_hash'").pluck().get() ?? null,
      shipped_at: state.prepare("SELECT value FROM state WHERE key = 'shipped_at'").pluck().get() ?? null }, null, 2));
    return;
  }
  const options = snapshotOptions();
  if (!options && flag("--if-public")) return;
  if (!options) throw new Error("The public site is none, so there's nothing to publish (public: in vocab/site.md, or QUOTE_PUBLIC).");
  const sql = option("--sql");
  const config = flag("--dry-run") || sql ? null : d1ConfigFrom(process.env, wranglerFile());
  if (!flag("--dry-run") && !sql && !config) {
    throw new Error("No D1 is configured (QUOTE_D1_PROXY_URL and QUOTE_D1_PROXY_TOKEN; `quote-mcp config` shows the settings); use --dry-run to build the snapshot for the preview.");
  }
  const summary = buildSnapshot(openReadOnly(), options, snapshotFile());
  console.log(snapshotLine(summary));
  if (sql) {
    const snap = new Database(summary.file, { readonly: true });
    mkdirSync(dirname(sql), { recursive: true });
    writeFileSync(sql, replicaScript(snap));
    snap.close();
    console.log(`Replica SQL written to ${sql}.`);
  }
  if (config) {
    const { queued, shipped, busy } = await tick(summary.file, openReplicaState(replicaStateFile()), d1Http(config));
    console.log(busy ? "Another tick (the server's drain, most likely) is shipping to D1 now; it picks up this snapshot's changes too."
      : `Replica in D1: ${queued} queued, ${shipped} shipped.`);
  }
}

/** Each setting, where it came from, and what each feature still needs; secrets show only as set. */
function configCommand() {
  console.log(configReport(process.env, loadSiteSettings(introFile()), wranglerFile()));
}

async function serveCommand() {
  const settings = loadSiteSettings(introFile());
  const previewPort = publicPort(process.env, settings) ?? undefined;
  const publicUrl = siteSetting("QUOTE_PUBLIC_URL", process.env, settings) || undefined;
  const conceptSets = sets();
  const snapshot = level() === "none" ? undefined : snapshotReader(snapshotFile());
  const site = level() === "none" ? undefined : snapshotSite(snapshotFile());
  const replica = snapshot ? startDrain(snapshotFile(), replicaStateFile(), process.env, wranglerFile()) : undefined;
  // The concepts or a quote changed: rebuild the public snapshot, which the drain then ships. By this file's own path,
  // so a deploy that has moved `current` but not restarted the server yet doesn't run the new release's code.
  const self = [...process.execArgv, fileURLToPath(import.meta.url)];
  const rebuild = snapshotRebuilder(process.execPath, [...self, "publish", "--dry-run", "--if-public"], console.error, undefined, 3000);
  const imports = importer(process.execPath, [...self, "import"]);
  const terms = startTermSync({ file: process.env.QUOTE_DB ?? "data/quotes.db", sets: conceptSets, onApplied: rebuild });
  const options = { host: process.env.QUOTE_HOST ?? "0.0.0.0", port: Number(process.env.QUOTE_PORT ?? 8010), mapDir: process.env.QUOTE_MAP_DIR || undefined, sets: conceptSets, snapshot, site, replica, terms: terms.status, schemes: terms.follower, changed: rebuild, imports, capture: capture(), tls: tlsListener(), previewPort, publicUrl, holdings: holdingsConfig() ?? undefined };
  await serveHttp(openReadOnly(), options);
  if (previewPort !== undefined) await servePublic({ ...options, port: previewPort });
}

/** HTTPS for the same server, when a certificate is configured. A missing file leaves HTTP running. */
function tlsListener(): { cert: Buffer; key: Buffer; port: number } | undefined {
  const certPath = process.env.QUOTE_TLS_CERT?.trim();
  const keyPath = process.env.QUOTE_TLS_KEY?.trim();
  if (!certPath || !keyPath) return undefined;
  try {
    return { cert: readFileSync(certPath), key: readFileSync(keyPath), port: Number(process.env.QUOTE_TLS_PORT) || 8443 };
  } catch (error) {
    console.error(`HTTPS not started: ${(error as Error).message}`);
    return undefined;
  }
}

/** Each concept set as the store has it now; fails when a set names a concept the scheme doesn't have. */
function setsCommand() {
  const listed = listSets(openReadOnly(), sets());
  console.log(JSON.stringify(listed, null, 2));
  const missing = listed.filter((s) => s.missing.length);
  if (missing.length) throw new Error(`Concepts not in their scheme: ${missing.map((s) => `${s.slug} (${s.missing.join(", ")})`).join("; ")}.`);
}

function termsClient() {
  const config = terminologyConfig();
  if (!config) throw new Error("TERMINOLOGY_BASE is off; there's nothing to follow.");
  return terminologyClient(config);
}

/** Follows terminology-mcp's schemes by hand; see the usage above. */
async function termsCommand() {
  const db = openDb();
  const followed = followedSchemes(db);
  const only = option("--scheme");
  if (flag("--scheme") && !followed.includes(only ?? "")) throw new Error(`--scheme needs one of the followed schemes: ${followed.join(", ")}.`);
  const schemes = only ? [only] : followed;
  if (flag("--status")) {
    console.log(JSON.stringify(Object.fromEntries(schemes.map((s) => [s, readCursor(db, s)])), null, 2));
    return;
  }
  if (flag("--rebootstrap")) {
    for (const s of schemes) clearCursor(db, s);
    console.log(`Cursor cleared for ${schemes.join(", ")}; the next pass bootstraps from terminology-mcp's state.`);
    return;
  }
  const client = termsClient();
  const print = (label: string, lines: string[] | undefined) => {
    if (lines?.length) console.log(`${label}\n${lines.map((l) => `  ${l}`).join("\n")}`);
  };
  // Always every followed scheme's progress, though --scheme ran one: they're one subscriber.
  const report = async (reset = false) => {
    const progress = followedProgress(db, followed);
    if (progress) await reportProgress(client, { ...progress, reset });
  };
  const accept = option("--accept");
  if (accept !== undefined) {
    const n = Number(accept);
    if (!Number.isInteger(n)) throw new Error("--accept needs a change number.");
    const held = schemes.filter((s) => readCursor(db, s)?.blocked?.at === n);
    if (held.length > 1) throw new Error(`${held.join(" and ")} are both held at change ${n}; say which with --scheme.`);
    if (!held.length) {
      const at = schemes.flatMap((s) => { const b = readCursor(db, s)?.blocked; return b ? [`${s} at ${b.at}`] : []; });
      throw new Error(at.length ? `No scheme is held at change ${n}; held: ${at.join(", ")}.` : "No scheme is held at any change.");
    }
    const result = await acceptHeldChange({ db, client, n, repointTo: option("--repoint"), scheme: held[0] });
    resolvePendingTags(db);
    await report();
    print("Applied:", result.lines);
    console.log(`Accepted change ${n} (${result.change.kind}) for ${held[0]}; its cursor is at ${n}, and the next pass continues after it.`);
    // The next pass may find nothing new, and wouldn't rebuild for this one.
    const publish = snapshotOptions();
    if (publish) console.log(snapshotLine(buildSnapshot(db, publish, snapshotFile())));
    return;
  }
  const apply = flag("--apply");
  const failed: string[] = [];
  let changed = false;
  let reset = false;
  for (const scheme of schemes) {
    try {
      const result = await runTermSync({ db, client, sets: sets(), apply, scheme });
      console.log(`${scheme} from terminology-mcp ${apply ? "" : "(dry run) "}${result.outcome} against ${client.baseUrl}: through ${result.through}, head ${result.head ?? "?"}.`);
      print(apply ? "Applied:" : "Would apply:", result.lines);
      print("Problems (reported, not applied):", result.problems?.map((p) => `${p.code}: ${p.reason}`));
      if (result.blocked) console.log(`Held at change ${result.blocked.at} (${result.blocked.code}): ${result.blocked.reason}`);
      if (result.outcome === "bootstrap-held") console.log("The bootstrap is held: nothing was written. Resolve the slug problems above first.");
      changed ||= ["applied", "bootstrapped", "held"].includes(result.outcome);
      reset ||= !!result.reset;
    } catch (error) {
      failed.push(`${scheme}: ${(error as Error).message}`);
    }
  }
  if (apply && failed.length < schemes.length) await report(reset);
  if (apply && changed) {
    const linked = resolvePendingTags(db);
    if (linked) console.log(`${linked} quote${linked === 1 ? "" : "s"} linked to concepts their tags name.`);
    const publish = snapshotOptions();
    if (publish) console.log(snapshotLine(buildSnapshot(db, publish, snapshotFile())));
  }
  const wordnet = wordnetConfig();
  // The synsets are extra: a WordNet outage is reported, never a failed terms pass, and the next run retries.
  if (apply && wordnet) {
    try {
      console.log(`WordNet synsets from ${wordnet.baseUrl}: ${await refreshSynsets(db, wordnetLookup(wordnet), wordnet.graph)} concepts updated.`);
    } catch (error) {
      console.error(`WordNet synsets not updated (the next run retries): ${(error as Error).message}`);
    }
  }
  if (failed.length) throw new Error(failed.join("\n"));
}

/** Proposes a tag that isn't a concept to terminology-mcp, with a quote as evidence. */
async function proposeCommand() {
  const tag = argv[0];
  if (!tag || tag.startsWith("--")) throw new Error("Name the tag: quote-mcp propose <tag> [--scheme <slug>] [--quote <id>] [--label …] [--broader <slug>] [--note …] [--alt a,b] [--send]");
  const quote = option("--quote");
  const body = proposal(openReadOnly(), tag, {
    quote: quote === undefined ? undefined : Number(quote), scheme: option("--scheme"), label: option("--label"), broader: option("--broader"), note: option("--note"),
    altLabels: option("--alt")?.split(",").map((a) => a.trim()).filter(Boolean),
  });
  if (!flag("--send")) {
    console.log(`${JSON.stringify(body, null, 2)}\n(not sent; add --send to propose it)`);
    return;
  }
  const answer = await termsClient().propose(body);
  console.log(`Proposed "${body.label}" as ${String(answer.slug)} (${String(answer.id)}, ${String(answer.status)}), change ${String(answer.change)}. The subscriber adds it as a provisional concept, and links the tag to it.`);
}

async function migrateCommand() {
  const file = process.env.QUOTE_DB ?? "data/quotes.db";
  const backup = option("--backup");
  if (backup && existsSync(file)) {
    const old = new Database(file, { readonly: true, fileMustExist: true });
    const version = Number(old.pragma("user_version", { simple: true }));
    if (version < SCHEMA_VERSION) {
      rmSync(backup, { force: true });
      await old.backup(backup);
      console.log(`Copied the store at schema ${version} to ${backup}.`);
    }
    old.close();
  }
  console.log(`The store is at schema ${openDb().pragma("user_version", { simple: true })}.`);
}

/** Rebuilds the public snapshot after a change to the store, when the site is public. */
function publishFrom(db: Database.Database, report: (line: string) => void = console.log) {
  const publish = snapshotOptions();
  if (publish) report(snapshotLine(buildSnapshot(db, publish, snapshotFile())));
}

/** The quote --id names, if it's given. A missing or bad value stops here: it must never read as "every quote". */
function quoteIdOption(command: string): number | undefined {
  if (!flag("--id")) return undefined;
  const value = option("--id");
  if (!value || !/^[1-9]\d*$/.test(value)) throw new Error(`${command} --id needs a quote's number. Nothing was done.`);
  return Number(value);
}

/** Compares typed quotes with their stored raw, and changes nothing. */
function auditCommand() {
  onlyFlags("audit", ["--json", "--id", "--kind"]);
  const id = quoteIdOption("audit");
  const db = openReadOnly();
  if (id !== undefined) {
    const r = auditOf(db, id);
    if (!r) throw new Error(`Quote ${id} isn't a typed quote with a stored raw.`);
    console.log(flag("--json") ? JSON.stringify(r, null, 2) : [
      `Quote ${r.id} (${r.status}${r.edited ? ", edited" : ""}), from ${r.origin.kind} ${r.origin.ref}`, `Kinds: ${r.kinds.join(", ") || "none"}`,
      "", "--- Raw", r.raw, "", "--- Stored", r.stored.text, `page: ${r.stored.locator ?? "none"}`, `comment: ${r.stored.comment ?? "none"}`,
      ...r.parsed.flatMap((p, i) => ["", `--- The parser now reads${r.parsed.length > 1 ? `, part ${i + 1} of ${r.parsed.length}` : ""}`, p.text ?? "", `page: ${p.locator ?? "none"}`, `comment: ${p.comment ?? "none"}`, `flags: ${p.flags.join(", ") || "none"}`, ...p.problems.map((x) => `problem: ${x}`)]),
    ].join("\n"));
    return;
  }
  const report = auditStore(db);
  if (flag("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const kind = argv.includes("--kind") ? option("--kind") : undefined;
  if (kind !== undefined) {
    if (!(kind in AUDIT_KINDS)) throw new Error(`No audit kind "${kind}". Kinds: ${Object.keys(AUDIT_KINDS).join(", ")}.`);
    for (const r of report.records.filter((x) => x.kinds.includes(kind as AuditKind))) console.log(`#${r.id} (${r.status}${r.edited ? ", edited" : ""}) ${r.stored.text.replace(/\s+/g, " ").slice(0, 100)}`);
    return;
  }
  console.log(`${report.quotes} quotes: ${report.checked} typed and checked, ${report.notTyped} saved another way and not checked. ${report.clean} clean.`);
  for (const [k, about] of Object.entries(AUDIT_KINDS)) {
    const v = report.kinds[k as AuditKind];
    console.log(`${String(v.count).padStart(4)}  ${k}: ${about}${v.verified ? `, ${v.verified} verified` : ""}${v.edited ? `, ${v.edited} edited` : ""}${v.count ? `\n      ${v.ids.join(", ")}` : ""}`);
  }
  console.log("\nA record can be in several kinds. quote-mcp audit --id <n> shows one side by side. This changed nothing.");
}

/** Adds catalogue authors to Zotero items in Business and Literature that have none. */
async function authorsCommand() {
  onlyFlags("authors", ["--apply"]);
  const apply = flag("--apply");
  const url = process.env.QUOTE_DRUPAL_URL;
  if (!url) throw new Error("Set QUOTE_DRUPAL_URL. Nothing was done.");
  const db = openExisting();
  try {
    const catalogue = await loadBiblioCatalogue(url);
    const plan = authorFills(mirrorItems(db), catalogue, BUSINESS_AND_LITERATURE);
    const byLibrary = new Map<string, number>();
    for (const fill of plan.fills) byLibrary.set(fill.library, (byLibrary.get(fill.library) ?? 0) + 1);
    console.log(`${plan.fills.length} items would gain an author. ${plan.gaps.length} have no single catalogue record.`);
    for (const [library, n] of byLibrary) console.log(`  ${library}: ${n}`);
    for (const fill of plan.fills) {
      const names = fill.creators.filter((c) => c.creatorType === "author").map((c) => c.lastName ? `${c.lastName}, ${c.firstName ?? ""}`.replace(/, $/, "") : c.name).join("; ");
      console.log(`${fill.library} ${fill.key} ${fill.citekey ?? ""} ← ${names}`);
    }
    if (plan.gaps.length) {
      console.log("\nLeft as they are:");
      for (const gap of plan.gaps) console.log(`${gap.library} ${gap.key} ${gap.citekey ?? ""} (${gap.why}) ${gap.title}`);
    }
    if (!apply) {
      console.log("\nNothing was written to Zotero. Run with --apply to add these authors. Better BibTeX refreshes the citekeys after that; run citekeys again so a stored citation follows.");
      return;
    }
    const apiKey = process.env.QUOTE_ZOTERO_WRITE_KEY?.trim() || process.env.QUOTE_ZOTERO_API_KEY?.trim() || "";
    if (!apiKey) throw new Error("Set QUOTE_ZOTERO_WRITE_KEY. Nothing was written.");
    const result = await addAuthors(plan.fills, apiKey);
    console.log(`\nWrote authors on ${result.written}. Left ${result.skipped} that already had an author.`);
    for (const failure of result.failed) console.log(`${failure.key}: ${failure.error}`);
    if (result.failed.length) throw new Error(`${result.failed.length} item${result.failed.length === 1 ? "" : "s"} were not updated.`);
  } finally {
    db.close();
  }
}

/** One time: rewrites [bib] markers the retired Drupal site left behind as the work's Better BibTeX citekey. */
async function citekeysCommand() {
  onlyFlags("citekeys", ["--dry-run"]);
  const dryRun = flag("--dry-run");
  const db = dryRun ? openExisting() : openDb();
  try {
    const url = process.env.QUOTE_DRUPAL_URL;
    const catalogue = url ? await loadBiblioCatalogue(url) : [];
    if (!url) console.log("QUOTE_DRUPAL_URL is unset, so only citekeys already in the Zotero mirror are used.");
    else console.log(`The retired site's catalogue has ${catalogue.length} citekeys.`);
    const report = canonicalizeCitekeys(db, { dryRun, catalogue });
    const followed = report.refreshed ? `, ${report.refreshed} stored citekey${report.refreshed === 1 ? "" : "s"} followed a newer Better BibTeX key` : "";
    console.log(`${report.quotes} quote${report.quotes === 1 ? "" : "s"}, ${report.markers} marker${report.markers === 1 ? "" : "s"}. ${report.resolved} resolved to a Better BibTeX citekey, ${report.kept} left as the old key${followed}.`);
    for (const key of report.keys) console.log(`  ${key.from} → ${key.to} (${key.count})`);
    if (dryRun && report.quotes) console.log("\nNothing was saved. Run without --dry-run to write these citekeys.");
    else if (report.quotes) console.log("\nSaved. A quote's history has the text from before.");
  } finally {
    db.close();
  }
}

/** Repairs typed quotes from their stored raw, by the pattern they were typed to. */
function repairCommand() {
  onlyFlags("repair", ["--dry-run", "--id", "--json"]);
  const dryRun = flag("--dry-run");
  const json = flag("--json");
  const only = quoteIdOption("repair");
  const db = dryRun ? openExisting() : openDb();
  try {
    const r = repairQuotes(db, { dryRun, only });
    if (json) {
      console.log(JSON.stringify(r, null, 2));
    } else {
      console.log(repairReport(r, dryRun));
    }
    // With --json, stdout holds the JSON and nothing else.
    const report = json ? console.error : console.log;
    if (dryRun) report("Dry run: nothing was saved.");
    else if (r.repairs.length) publishFrom(db, report);
  } finally {
    db.close();
  }
}

/** Matches works to Zotero from the store, after bringing the mirror of each library up to date. */
async function rematchCommand() {
  onlyFlags("rematch", ["--dry-run"]);
  const dryRun = flag("--dry-run");
  const config = zoteroConfig();
  const db = dryRun ? openExisting() : openDb();
  try {
    if (dryRun) say("Reading the Zotero mirror as the last sync left it.\n");
    else for (const library of zoteroSources(config.library)) await syncLibrary(db, new ZoteroClient({ ...config, library }, (t) => say(`\n${t}`)), library, say);
    const r = rematchWorks(db, { primary: config.library, dryRun });
    console.log(`Checked ${r.checked} works. ${dryRun ? "Would change" : "Changed"} ${r.changes.length}, moving ${r.changes.reduce((n, c) => n + c.quotes, 0)} quotes.`);
    for (const c of r.changes) console.log(`  ${c.title} (${c.from} \u2192 ${c.to}, ${c.quotes} quote${c.quotes === 1 ? "" : "s"})`);
    for (const m of r.authorMismatches) console.log(`Check this match, no author in common: ${m.title} (${m.authors.join("; ")}) and Zotero ${m.zotero} (${m.creators.join("; ") || "no authors"}).`);
    console.log(`Works with quotes${dryRun ? ", after this" : ""}: ${Object.entries(r.works).map(([k, n]) => `${n} ${k}`).join(", ")}.`);
    if (dryRun) {
      console.log("Dry run: nothing was saved.");
      return;
    }
    if (r.updated) publishFrom(db);
  } finally {
    db.close();
  }
}

/** EPUB quotes saved before add_quote kept the chapter: their chapter as the locator. */
async function locatorsCommand() {
  onlyFlags("locators", ["--apply", "--id"]);
  const apply = flag("--apply");
  const raw = flag("--id") ? (option("--id") ?? "").split(",").map((n) => n.trim()) : undefined;
  const ids = raw?.map(Number);
  if (ids && (!ids.length || ids.some((n, i) => !raw![i] || !Number.isInteger(n) || n < 1))) throw new Error("--id takes quote numbers, such as --id 844,845. Nothing was done.");
  const db = apply ? openDb() : openExisting();
  try {
    const actor = process.env.SUDO_USER || userInfo().username;
    const fills = fillChapterLocators(db, { apply, ids, actor });
    for (const f of fills) console.log(`  ${f.id}: ${f.from ? `${f.from} → ` : ""}${f.locator}  (${f.section})`);
    console.log(`${fills.length} quote${fills.length === 1 ? "" : "s"} ${apply ? "given" : "would get"} a chapter locator, or a corrected one.`);
    const corpus = corpusConfig();
    if (!corpus) say("corpus-mcp is off (CORPUS_BASE): pages are checked against each quote's stored anchor only.\n");
    const pages = await fillPageLocators(db, corpus ? corpusClient(corpus) : null, { apply, ids, actor });
    for (const f of pages) console.log(`  ${f.id}: p. ${f.from} → p. ${f.to}${f.source === "anchor" ? "  (from the stored anchor)" : ""}${f.edited ? "  (edited by a person: left alone)" : ""}`);
    const moved = pages.filter((f) => !f.edited).length;
    console.log(`${moved} quote${moved === 1 ? "" : "s"} ${apply ? "moved" : "would move"} to the printed page the passage is on.`);
    // Quotes saved before corpus-mcp and papers-mcp sent label_source (docs/dev-briefs/unpaginated-locators.md §6.5).
    const places = fillPlaceLocators(db, { apply, ids, actor });
    for (const f of places) {
      const why = f.left === "edited" ? "  (edited by a person: left alone)" : f.left === "proposal" ? "  (a proposal is pending: left for review)" : "";
      console.log(`  ${f.id}: ${f.from ?? "(none)"} → ${f.to ?? "(none)"}  [${f.flags.join(", ")}]  ${f.reason}${why}`);
    }
    const placed = places.filter((f) => !f.left).length;
    console.log(`${placed} quote${placed === 1 ? "" : "s"} ${apply ? "given" : "would get"} the place their source's page labels support.${apply ? "" : " Dry run: nothing was saved; --apply writes it."}`);
    if (apply && (fills.length || moved || placed)) publishFrom(db);
  } finally {
    db.close();
  }
}

async function takeCorpusQuotesCommand() {
  const config = corpusConfig();
  if (!config) throw new Error("CORPUS_BASE is off; there's no corpus-mcp to take quotes from.");
  const corpus = corpusClient(config);
  const skip = (option("--skip") ?? "").split(",").map((n) => Number(n.trim())).filter((n) => Number.isInteger(n) && n > 0);
  const db = openDb();
  try {
    const results = await importCorpusQuotes(db, corpus, await corpus.quotes(), { primary: process.env.QUOTE_ZOTERO_LIBRARY || null, skip, dryRun: flag("--dry-run") });
    console.log(JSON.stringify(results, null, 2));
    if (results.some((r) => r.error)) process.exitCode = 1;
  } finally {
    db.close();
  }
}

function proposalsCommand() {
  const accept = option("--accept");
  const reject = option("--reject");
  const db = openDb();
  try {
    if (accept || reject) {
      const id = Number(accept ?? reject);
      if (!Number.isInteger(id) || id < 1) throw new Error(`Give a proposal number, not ${accept ?? reject}.`);
      const reviewer = process.env.SUDO_USER || userInfo().username;
      const r = reviewProposal(db, id, accept ? "accept" : "reject", reviewer, option("--note"));
      console.log(`Proposal ${id} ${r.proposal.status}; quote ${r.quote.id} is now:\n${JSON.stringify({ text: r.quote.text, locator: r.quote.locator, chapter_author: r.quote.chapter_author }, null, 2)}`);
      return;
    }
    const status = (option("--status") ?? "pending") as "pending" | "accepted" | "rejected";
    const list = listProposals(db, { status, limit: 200 });
    if (!list.total) return console.log(`No ${status} proposals.`);
    for (const p of list.proposals) {
      console.log(`\n${p.id}. Quote ${p.quote.id}${p.quote.work ? ` (${p.quote.work})` : ""}, by ${p.proposer}, ${p.created_at.slice(0, 10)}: ${p.rationale}${p.evidence ? `\n   Evidence: ${p.evidence}` : ""}`);
      for (const k of Object.keys(p.change) as (keyof typeof p.change)[]) console.log(`   ${k}: ${JSON.stringify(p.before[k] ?? null)}\n     → ${JSON.stringify(p.change[k] ?? null)}`);
    }
    if (status === "pending") console.log("\nquote-mcp proposals --accept <n> | --reject <n> [--note \"…\"]");
  } catch (error) {
    if (error instanceof ToolError) throw new Error(error.message);
    throw error;
  } finally {
    db.close();
  }
}

/** Lists what the public site holds back, or promotes records by hand (a person's act; no MCP tool does it). */
function promoteCommand() {
  onlyFlags("promote", ["--undo", "--reason"]);
  const ids = argv.filter((a, i) => !a.startsWith("-") && argv[i - 1] !== "--reason").flatMap((a) => a.split(",")).filter(Boolean);
  for (const id of ids) if (!/^[1-9]\d*$/.test(id)) throw new Error(`promote takes quote numbers, not ${id}. Nothing was done.`);
  const db = openDb();
  try {
    if (!ids.length) {
      const chosen = publicChooser(db);
      const held = (db.prepare(`SELECT id, kind, text, comment FROM quotes q WHERE status != 'unparsed' AND ${HELD_SQL} IS NOT NULL ORDER BY id`).all() as { id: number; kind: string; text: string; comment: string | null }[])
        .map((q) => ({ q, c: chosen(q) }));
      if (!held.length) return console.log("Nothing is held back from the public site.");
      for (const { q, c } of held) console.log(`${q.id}. ${(q.kind === "note" ? q.comment ?? "" : q.text).slice(0, 80).replace(/\s+/g, " ")}\n   ${c.reason}`);
      console.log(`\n${held.length} held back. quote-mcp promote <id>,… [--reason "…"] shows one on the public site.`);
      return;
    }
    const actor = process.env.SUDO_USER || userInfo().username;
    for (const id of ids.map(Number)) {
      const c = promote(db, id, actor, { undo: flag("--undo"), reason: option("--reason") });
      console.log(`${id}: ${c.shown ? "shown" : "not shown"}. ${c.reason}`);
    }
    publishFrom(db);
  } catch (error) {
    if (error instanceof ToolError) throw new Error(error.message);
    throw error;
  } finally {
    db.close();
  }
}

const commands: Record<string, () => unknown> = {
  import: importCommand, migrate: migrateCommand, export: exportCommand, backup: backupCommand, stats: statsCommand, sets: setsCommand, publish: publishCommand, config: configCommand, serve: serveCommand,
  terms: termsCommand, propose: proposeCommand, "take-corpus-quotes": takeCorpusQuotesCommand, rematch: rematchCommand, locators: locatorsCommand, audit: auditCommand, repair: repairCommand, citekeys: citekeysCommand, authors: authorsCommand, proposals: proposalsCommand, promote: promoteCommand,
  stdio: () => serveStdio(openReadOnly(), sets(), capture()),
};
const command = commands[process.argv[2] ?? ""];
if (!command) {
  say(`Usage: quote-mcp ${Object.keys(commands).join(" | ")}\n`);
  process.exit(2);
}
// Through then, so a command that throws at once is reported the same way as one that fails later.
Promise.resolve().then(command).catch((error) => {
  say(`${(error as Error).message}\n`);
  process.exit(1);
});
