import type { DB } from "./db.js";

/**
 * What holdings-mcp's checks have waiting for quote-mcp (GET /api/worklist?owner=quote-mcp, on the LAN), each tied
 * to a work here where it names one, with what to do about it. The admin home lists them; a work's quotes page
 * (/admin/quotes?work=<id>) shows its own at the top. Items are dismissed on holdings-mcp's worklist, not here.
 */

export const DEFAULT_HOLDINGS_BASE = "http://holdings-mcp.localdomain:8000";

/** HOLDINGS_BASE, or holdings-mcp's usual address; "off" turns the panel off. */
export function holdingsConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string } | null {
  const base = env.HOLDINGS_BASE?.trim() || DEFAULT_HOLDINGS_BASE;
  return base.toLowerCase() === "off" ? null : { baseUrl: base.replace(/\/+$/, "") };
}

export interface WaitingItem {
  check: string;
  /** The check's name for a person. */
  label: string;
  severity: string;
  ref: string;
  detail: string;
  /** What to do here, for this check (or holdings' own fix text for a check this server doesn't know). */
  action: string;
  first_seen: string | null;
  /** The work the item is about, when it names one that's here. */
  work: { id: number; title: string } | null;
}

export interface Waiting {
  items: WaitingItem[];
  /** holdings-mcp's worklist page for quote-mcp, where items are dismissed. */
  worklist: string;
  /** Why holdings-mcp couldn't be read; the items are then empty. */
  error?: string;
}

interface RawItem {
  check?: string; label?: string; severity?: string; ref?: string; detail?: string; fix?: string; first_seen?: string;
  target?: { service?: string; id?: string | number };
}

const TIMEOUT_MS = 3000;
const CACHE_MS = 60_000;
interface Read { base: string; at: number; raw: RawItem[]; worklist: string | null; error?: string }
let cache: Read | null = null;
/** The read under way, which requests arriving meanwhile share rather than asking again. */
let reading: { base: string; done: Promise<Read> } | null = null;

/** Clears the cached answer (tests). */
export function forgetWaiting(): void { cache = null; reading = null; }

async function readWorklist(base: string, fetchImpl: typeof fetch): Promise<Read> {
  try {
    const res = await fetchImpl(`${base}/api/worklist?owner=quote-mcp`, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`it answered ${res.status}`);
    const body = await res.json() as { items?: unknown; worklist?: unknown };
    if (!Array.isArray(body.items)) throw new Error("its worklist had no items");
    return { base, at: Date.now(), raw: body.items as RawItem[], worklist: typeof body.worklist === "string" ? body.worklist : null };
  } catch (error) {
    const why = (error as Error).name === "TimeoutError" ? "no answer in 3 seconds" : (error as Error).message;
    return { base, at: Date.now(), raw: [], worklist: null, error: `holdings-mcp couldn't be read (${why}), so what's waiting for quote-mcp isn't shown.` };
  }
}

/** The items waiting for quote-mcp, read from holdings-mcp at most once a minute; an error, not a throw, when it can't be read. */
export async function waitingForQuotes(db: DB, base: string, fetchImpl: typeof fetch = fetch): Promise<Waiting> {
  let read = cache;
  if (!read || read.base !== base || Date.now() - read.at >= CACHE_MS) {
    if (!reading || reading.base !== base) {
      const done = readWorklist(base, fetchImpl);
      const mine = { base, done };
      reading = mine;
      // Only the read still under way fills the cache, so a slow one started earlier can't overwrite a newer answer.
      void done.then((r) => { if (reading === mine) { cache = r; reading = null; } });
    }
    read = await reading.done;
  }
  const worklist = read.worklist ?? `${base}/worklist?owner=quote-mcp`;
  return { items: read.raw.map((r) => toItem(db, r)), worklist, ...(read.error ? { error: read.error } : {}) };
}

const ZOTERO_ITEM = /\b((?:users|groups)\/\d+)\/([A-Z0-9]{8})\b/;

function toItem(db: DB, r: RawItem): WaitingItem {
  const check = r.check ?? "";
  const ref = r.ref ?? "", detail = r.detail ?? "";
  const z = ZOTERO_ITEM.exec(detail) ?? ZOTERO_ITEM.exec(ref);
  return {
    check, label: r.label || check, severity: r.severity ?? "", ref, detail, first_seen: r.first_seen ?? null,
    work: workFor(db, r), action: actionFor(check, z?.[2] ?? null, r.fix),
  };
}

/**
 * The work an item is about: its target when holdings names quote-mcp, else a quote:<id> in its ref. A work since
 * absorbed into another (rematch) is found by the origin its old id left.
 */
function workFor(db: DB, r: RawItem): { id: number; title: string } | null {
  const named = r.target?.id !== undefined && (!r.target.service || r.target.service === "quote-mcp") ? String(r.target.id) : /^quote:(\d+)$/.exec(r.ref ?? "")?.[1];
  return named ? currentWork(db, named) : null;
}

/** The work a work id names now: that work, or the one it was absorbed into by rematch (its old id is an origin there). */
export function currentWork(db: DB, id: string): { id: number; title: string } | null {
  if (!/^\d{1,9}$/.test(id)) return null;
  const byId = db.prepare("SELECT id, title FROM works WHERE id = ?");
  const work = byId.get(Number(id)) as { id: number; title: string } | undefined;
  if (work) return work;
  const into = db.prepare("SELECT work_id FROM work_origins WHERE kind = 'work' AND ref = ?").pluck().get(id) as number | undefined;
  return into === undefined ? null : (byId.get(into) as { id: number; title: string } | undefined) ?? null;
}

function actionFor(check: string, key: string | null, fix: string | undefined): string {
  const item = key ? `Zotero item ${key}` : "the Zotero item";
  switch (check) {
    case "items-exist":
      return `Restore ${item} from Zotero's trash, or run quote-mcp rematch on the server to match the work to another item; with several editions to choose from, it then waits under Works with several Zotero editions.`;
    default:
      return fix ? `Fix: ${fix}` : "See holdings' worklist.";
  }
}
