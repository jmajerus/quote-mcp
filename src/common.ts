/**
 * Small pieces shared by the store's queries (src/queries.ts) and the public site's (src/published.ts),
 * with no Node dependencies, so the public site's code can run in a Worker.
 */

/** A request the caller can fix (no such quote, a search with no words): the message says what to do. */
/** An error to show the caller. `data` carries what an API answer needs besides the message (a code, closest passages). */
export class ToolError extends Error {
  constructor(message: string, readonly data?: Record<string, unknown>) {
    super(message);
  }
}

/** The scheme whose concepts go by their bare slug, in links and in names; another scheme's are written scheme:slug. */
export const HOME_SCHEME = "human-work";

/** A concept's name in a link or an answer: findConcept finds that concept by it, even when two schemes share a slug. */
export function conceptKey(c: { scheme: string; slug: string }): string {
  return c.scheme === HOME_SCHEME ? c.slug : `${c.scheme}:${c.slug}`;
}

/** Rows a scheme at a time, the home scheme's first and the others by slug, each scheme's in the order given. */
function schemesInOrder<T extends { scheme: string }>(rows: T[]): T[][] {
  const by = new Map<string, T[]>();
  for (const r of rows) (by.get(r.scheme) ?? by.set(r.scheme, []).get(r.scheme)!).push(r);
  return [...by].sort(([a], [b]) => Number(b === HOME_SCHEME) - Number(a === HOME_SCHEME) || (a < b ? -1 : 1)).map(([, list]) => list);
}

interface Named { scheme: string; slug: string; label: string; alt_labels: string }
const namedAlso = (c: Named, n: string) => (JSON.parse(c.alt_labels || "[]") as string[]).some((a) => a.toLowerCase() === n);

/**
 * The concept a name (lower case, without its scheme) means: by slug or label, then alternative label, in the home
 * scheme before any other, so following another scheme never changes what a name already meant. A slug a concept
 * had before comes last, over every scheme.
 */
export function pickConcept<T extends Named & { former_slugs: string }>(rows: T[], n: string): T | undefined {
  const schemes = schemesInOrder(rows);
  for (const list of schemes) {
    const hit = list.find((c) => c.slug === n || c.label.toLowerCase() === n) ?? list.find((c) => namedAlso(c, n));
    if (hit) return hit;
  }
  return schemes.flat().find((c) => (JSON.parse(c.former_slugs || "[]") as string[]).includes(n));
}

/**
 * How tags resolve to concepts, ignoring case: by label, then alternative label, then slug, in the home scheme
 * before any other. A tag written scheme:name ("peace-studies:conflict") means that scheme's concept only.
 */
export function tagResolver<T extends Named>(rows: T[]): (tag: string) => T | undefined {
  const schemes = schemesInOrder(rows).map((list) => {
    const names = new Map<string, T>();
    const add = (name: string, c: T) => {
      if (!names.has(name)) names.set(name, c);
    };
    for (const c of list) add(c.label.toLowerCase(), c);
    for (const c of list) for (const alt of JSON.parse(c.alt_labels || "[]") as string[]) add(alt.toLowerCase(), c);
    for (const c of list) add(c.slug, c);
    return { scheme: list[0].scheme, names };
  });
  return (tag) => {
    const t = tag.trim().toLowerCase();
    for (const s of schemes) {
      const hit = s.names.get(t);
      if (hit) return hit;
    }
    const colon = t.indexOf(":");
    return colon < 0 ? undefined : schemes.find((s) => s.scheme === t.slice(0, colon))?.names.get(t.slice(colon + 1).trim());
  };
}

/** Old-site relation names, as people read them; "inverse" pairs are opposites (acceptance, rejection). */
export const RELATION_LABEL: Record<string, string> = { broader: "broader", narrower: "narrower", related: "related", inverse: "opposite" };

/** Relations a concept search can follow. Narrower and broader run the whole chain; related and opposite are one step. */
export const SEARCH_RELATIONS = ["narrower", "broader", "related", "opposite"] as const;
export type SearchRelation = (typeof SEARCH_RELATIONS)[number];

export const RELATION_TYPE: Record<SearchRelation, string> = { narrower: "narrower", broader: "broader", related: "related", opposite: "inverse" };

/** What a concept search keeps. No value means the concept named; `none` means nothing checked. */
export function includeChoice(values: string[] | null): { exact: boolean; include: SearchRelation[] } {
  if (!values) return { exact: true, include: [] };
  const asked = new Set(values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter((v) => v && v !== "none"));
  return { exact: asked.has("exact"), include: SEARCH_RELATIONS.filter((kind) => asked.has(kind)) };
}

/** One `include` query value for the choices. */
export function includeValue(exact: boolean, include: readonly SearchRelation[]): string {
  return [...(exact ? ["exact" as const] : []), ...include].join(",") || "none";
}

/** The concept when `exact` is set, plus those reached by following each named relation from it. */
export function relatedIds(id: number, edges: { from: number; to: number; type: string }[], include: readonly SearchRelation[], exact = true): number[] {
  const next = new Map<string, Map<number, number[]>>();
  for (const edge of edges) {
    const byFrom = next.get(edge.type) ?? new Map<number, number[]>();
    const list = byFrom.get(edge.from) ?? [];
    list.push(edge.to);
    byFrom.set(edge.from, list);
    next.set(edge.type, byFrom);
  }
  const seen = new Set<number>();
  if (exact) seen.add(id);
  for (const kind of include) {
    const deep = kind === "narrower" || kind === "broader";
    const walked = new Set<number>();
    const queue = [id];
    const step = next.get(RELATION_TYPE[kind]);
    while (queue.length) {
      const current = queue.pop()!;
      if (walked.has(current)) continue;
      walked.add(current);
      for (const to of step?.get(current) ?? []) {
        if (exact || to !== id) seen.add(to);
        if (deep) queue.push(to);
      }
    }
  }
  return [...seen];
}

/** Words and "quoted phrases" as an FTS5 query: every term required, a trailing * kept as a prefix match. */
export function ftsQuery(text: string): string {
  const terms = text.match(/"[^"]+"|\S+/g) ?? [];
  return terms.map((t) => {
    const prefix = t.endsWith("*") && !t.startsWith('"');
    const bare = t.replace(/^"|"$/g, "").replace(/\*$/, "").replace(/"/g, "");
    return bare ? `"${bare}"${prefix ? "*" : ""}` : "";
  }).filter(Boolean).join(" ");
}
