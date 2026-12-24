import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conceptKey } from "../src/common.js";
import type { DB } from "../src/db.js";
import { exportAll } from "../src/export.js";
import { readIntro } from "../src/intro.js";
import { openSnapshot } from "../src/published-sqlite.js";
import { conceptGraph, conceptTags, findConcept, getConcept, getQuote, overview, searchQuotes, worklist } from "../src/queries.js";
import { captureSpaces, listSets, setConcepts, storedSets } from "../src/sets.js";
import { renderSite } from "../src/site.js";
import { buildSnapshot } from "../src/snapshot.js";
import {
  type Change, type SchemeFollower, type Term, type TermScheme, type TermSet, type TerminologyClient, TerminologyError, acceptHeldChange, clearCursor, configuredSchemes, followedProgress, proposal, readCursor, runTermSync, startTermSync,
} from "../src/terminology.js";
import { makeStore } from "./fixture.js";

/**
 * Following a second scheme, peace-studies, beside human-work. Both have a "conflict" and a "dignity", so a name,
 * a tag, a link, a set, or a relation that forgot its scheme would show up here.
 */

const PEACE: TermScheme = { id: "peace-studies", label: "Peace Studies", description: "How peace is made", slugScope: "scheme", hierarchy: "graph" };
const HUMAN: TermScheme = { id: "human-work", label: "The human side of work", description: "Concepts from the Work Creatively site (workcreatively.org): themes in passages about people at work.", slugScope: "scheme", hierarchy: "graph" };
const term = (scheme: string, id: string, slug: string, rest: Partial<Term> = {}): Term => ({
  id, scheme, slug, label: slug.replace(/-/g, " "), altLabels: [], status: "active", broader: [], relations: [], links: [], aliases: [`quote-mcp:${scheme}:${slug}`], ...rest,
});
const human = (): Term[] => [
  term("human-work", "t_abuse", "abuse"), term("human-work", "t_mobbing", "mobbing", { broader: ["t_abuse"] }),
  term("human-work", "t_dignity", "dignity"), term("human-work", "t_conflict", "conflict", { relations: [{ type: "related", target: "t_abuse" }] }),
];
const peace = (): Term[] => [
  term("peace-studies", "p_conflict", "conflict", { relations: [{ type: "related", target: "p_dignity" }] }),
  term("peace-studies", "p_dignity", "dignity", { relations: [{ type: "related", target: "p_conflict" }] }),
  term("peace-studies", "p_transformation", "conflict-transformation", { altLabels: ["mobbing"], broader: ["p_conflict"] }),
];
const set = (scheme: string, id: string, slug: string, members: string[]): TermSet => ({ id, scheme, slug, label: slug, description: "", kind: "theme", ordered: false, members });

/** A terminology-mcp with both schemes: each one's state at version 10, and one changelog. */
function server() {
  const state = {
    log: "log-1", version: 10, changes: [] as Change[], reports: [] as Record<string, unknown>[], down: new Set<string>(),
    schemes: new Map([["human-work", HUMAN], ["peace-studies", PEACE]]), terms: [...human(), ...peace()],
    sets: [set("human-work", "s_h", "harm", ["t_abuse"]), set("peace-studies", "s_p", "harm", ["p_conflict"])],
  };
  const touches = (c: Change, scheme: string) => [...(c.afterTerms ?? []), ...(c.afterSets ?? []), ...(c.after ? [c.after] : [])].some((x) => (x as Term).scheme === scheme || x.id === scheme);
  const client: TerminologyClient = {
    baseUrl: "http://terms.test",
    state: async (scheme) => {
      if (state.down.has(scheme)) throw new TerminologyError(0, "unreachable");
      if (!state.schemes.has(scheme)) throw new TerminologyError(404, "Unknown scheme");
      return { log: state.log, version: state.version, schemes: [state.schemes.get(scheme)!], terms: state.terms.filter((t) => t.scheme === scheme), sets: state.sets.filter((s) => s.scheme === scheme) };
    },
    changes: async (since, scheme) => {
      if (state.down.has(scheme)) throw new TerminologyError(0, "unreachable");
      return { log: state.log, version: state.changes.at(-1)?.n ?? state.version, changes: state.changes.filter((c) => c.n > since && touches(c, scheme)) };
    },
    schemes: async () => {
      if (state.down.has("*")) throw new TerminologyError(0, "unreachable");
      return [...state.schemes.values()].map((x) => ({ ...x, terms: state.terms.filter((t) => t.scheme === x.id).length }));
    },
    reportProgress: async (report) => { state.reports.push(report); return {}; },
    propose: async () => ({}),
  };
  return { state, client };
}

let db: DB;
beforeEach(() => { db = makeStore(); });

/** Both schemes bootstrapped; the fixture's three human-work concepts come with their terms. */
async function followed() {
  const s = server();
  await runTermSync({ db, client: s.client, sets: [], scheme: "human-work" });
  await runTermSync({ db, client: s.client, sets: [], scheme: "peace-studies" });
  return s;
}
const idOf = (scheme: string, slug: string) => db.prepare("SELECT c.id FROM concepts c JOIN schemes s ON s.id = c.scheme_id WHERE s.slug = ? AND c.slug = ?").pluck().get(scheme, slug) as number;
/** Tags the fixture's dignity quote, as a person would. */
function tag(name: string): number {
  const quote = db.prepare("SELECT id FROM quotes WHERE text LIKE 'Everyone deserves%'").pluck().get() as number;
  db.prepare("INSERT INTO quote_tags (quote_id, tag, concept_id, origin) VALUES (?, ?, ?, 'person')").run(quote, name, conceptTags(db)(name));
  return quote;
}

describe("the schemes to follow", () => {
  it("are human-work alone unless QUOTE_TERMS_SCHEMES says more", () => {
    expect(configuredSchemes({})).toEqual(["human-work"]);
    expect(configuredSchemes({ QUOTE_TERMS_SCHEMES: " " })).toEqual(["human-work"]);
    expect(configuredSchemes({ QUOTE_TERMS_SCHEMES: "human-work, peace-studies,human-work" })).toEqual(["human-work", "peace-studies"]);
    expect(() => configuredSchemes({ QUOTE_TERMS_SCHEMES: "Peace Studies" })).toThrow(/isn't a scheme's slug/);
  });
});

describe("a second scheme's bootstrap", () => {
  it("adds the scheme, its concepts, and its sets, and leaves the first scheme's alone", async () => {
    await followed();
    expect(db.prepare("SELECT slug, label, description FROM schemes ORDER BY id").all()).toEqual([
      { slug: "human-work", label: HUMAN.label, description: HUMAN.description }, { slug: "peace-studies", label: "Peace Studies", description: "How peace is made" },
    ]);
    expect(idOf("peace-studies", "conflict")).not.toBe(idOf("human-work", "conflict"));
    expect(storedSets(db).map((s) => s.slug).sort()).toEqual(["harm", "peace-studies:harm"]);
    expect(readCursor(db)).toMatchObject({ through: 10 });
    expect(readCursor(db, "peace-studies")).toMatchObject({ through: 10 });
  });

  it("follows a scheme with no terms yet", async () => {
    const { state, client } = server();
    state.terms = human();
    state.sets = [];
    expect(await runTermSync({ db, client, sets: [], scheme: "peace-studies" })).toMatchObject({ outcome: "bootstrapped", through: 10 });
    state.changes = [{ n: 11, kind: "added", after: term("peace-studies", "p_new", "ceasefire") }];
    expect(await runTermSync({ db, client, sets: [], scheme: "peace-studies" })).toMatchObject({ outcome: "applied", through: 11 });
    expect(findConcept(db, "ceasefire")).toMatchObject({ scheme: "peace-studies" });
  });

  it("refuses a scheme whose slugs can repeat, and writes nothing", async () => {
    const { state, client } = server();
    state.schemes.set("peace-studies", { ...PEACE, slugScope: "siblings" });
    const result = await runTermSync({ db, client, sets: [], scheme: "peace-studies" });
    expect(result.outcome).toBe("bootstrap-held");
    expect(result.problems).toEqual([{ code: "slug-scope", reason: expect.stringMatching(/unique only among siblings/) }]);
    expect(readCursor(db, "peace-studies")).toBeNull();
    expect(db.prepare("SELECT COUNT(*) FROM schemes WHERE slug = 'peace-studies'").pluck().get()).toBe(0);
  });

  it("says when terminology-mcp has no such scheme", async () => {
    await expect(runTermSync({ db, client: server().client, sets: [], scheme: "piece-studies" })).rejects.toThrow(/no piece-studies scheme: make it there, or stop following it here/);
  });
});

describe("names two schemes share", () => {
  beforeEach(async () => { await followed(); });

  it("mean human-work's concept bare, and the other's as scheme:slug", () => {
    expect(findConcept(db, "conflict").scheme).toBe("human-work");
    expect(findConcept(db, "peace-studies:conflict").scheme).toBe("peace-studies");
    expect(findConcept(db, "conflict transformation").scheme).toBe("peace-studies");
    expect(conceptKey(findConcept(db, "conflict"))).toBe("conflict");
    expect(conceptKey(findConcept(db, "conflict-transformation"))).toBe("peace-studies:conflict-transformation");
  });

  it("resolve as tags the same way, so following a scheme never changes what a tag meant", () => {
    const resolve = conceptTags(db);
    expect(resolve("Conflict")).toBe(idOf("human-work", "conflict"));
    // An alternative label of the other scheme's doesn't take it either.
    expect(resolve("mobbing")).toBe(idOf("human-work", "mobbing"));
    expect(resolve("conflict transformation")).toBe(idOf("peace-studies", "conflict-transformation"));
    expect(resolve("peace-studies:conflict")).toBe(idOf("peace-studies", "conflict"));
    expect(resolve("Peace-Studies: conflict transformation")).toBe(idOf("peace-studies", "conflict-transformation"));
    expect(resolve("nowhere:conflict")).toBeNull();
  });

  it("are kept apart on a quote, in search, and in the export", () => {
    const quote = tag("peace-studies:conflict");
    expect(getQuote(db, quote).tags).toContainEqual({ tag: "peace-studies:conflict", concept: "peace-studies:conflict", origin: "person" });
    expect(searchQuotes(db, { concept: "peace-studies:conflict" }).total).toBe(1);
    expect(searchQuotes(db, { concept: "conflict" }).total).toBe(0);
    expect(exportAll(db).quotes.find((q) => (q as { id?: number }).id === quote)!.tags).toContainEqual({ tag: "peace-studies:conflict", scheme: "peace-studies", concept: "conflict", origin: "person" });
  });

  it("keep their relations apart in the export when schemes share slugs", () => {
    const insert = db.prepare("INSERT INTO concept_relations (from_id, to_id, type) VALUES (?, ?, 'related')");
    insert.run(idOf("human-work", "conflict"), idOf("peace-studies", "conflict"));
    const out = exportAll(db), key = (scheme: string, slug: string) => `urn:quote-mcp:concept:${scheme}:${slug}`;
    const keys = out.concepts.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(expect.arrayContaining([key("human-work", "conflict"), key("peace-studies", "conflict")]));
    expect(out.relations).toContainEqual({ from: key("peace-studies", "conflict"), to: key("peace-studies", "dignity"), type: "related" });
    expect(out.relations).not.toContainEqual({ from: key("human-work", "conflict"), to: key("human-work", "dignity"), type: "related" });
    expect(out.cross_scheme_relations).toEqual([{ from: key("human-work", "conflict"), to: key("peace-studies", "conflict"), type: "related" }]);
  });

  it("are offered on the capture page as names that resolve to the concept picked", () => {
    const labels = (id: string) => captureSpaces(db).find((s) => s.id === id)!.concepts.map((c) => c.label);
    expect(labels("scheme:human-work")).toEqual(["abuse", "conflict", "dignity", "mobbing"]);
    expect(labels("scheme:peace-studies").sort()).toEqual(["conflict transformation", "peace-studies:conflict", "peace-studies:dignity"]);
    const resolve = conceptTags(db);
    for (const label of labels("scheme:peace-studies")) expect(db.prepare("SELECT s.slug FROM concepts c JOIN schemes s ON s.id = c.scheme_id WHERE c.id = ?").pluck().get(resolve(label))).toBe("peace-studies");
  });

  it("keep their own relations, in the graph and in sets", () => {
    const { relations } = conceptGraph(db);
    expect(relations).toContainEqual({ scheme: "human-work", from: "conflict", to: "abuse", type: "related" });
    expect(relations).toContainEqual({ scheme: "peace-studies", from: "conflict", to: "dignity", type: "related" });
    expect(relations).not.toContainEqual({ scheme: "human-work", from: "conflict", to: "dignity", type: "related" });
    expect(setConcepts(db, [], "harm")).toEqual({ scheme: "human-work", slugs: ["abuse"] });
    expect(setConcepts(db, [], "peace-studies:harm")).toEqual({ scheme: "peace-studies", slugs: ["conflict"] });
    expect(listSets(db).map((s) => [s.slug, s.missing])).toEqual([["harm", []], ["peace-studies:harm", []]]);
  });
});

describe("a relation between the schemes", () => {
  it("shows on both concepts whichever scheme arrived first, and stays out of the graph", async () => {
    const { state, client } = server();
    state.terms.find((t) => t.id === "t_dignity")!.relations = [{ type: "related", target: "p_dignity" }];
    state.terms.find((t) => t.id === "p_dignity")!.relations!.push({ type: "related", target: "t_dignity" });
    for (const scheme of ["human-work", "peace-studies"]) await runTermSync({ db, client, sets: [], scheme });
    expect(getConcept(db, "dignity").relations.related).toEqual([{ scheme: "peace-studies", slug: "dignity", label: "dignity" }]);
    expect(getConcept(db, "peace-studies:dignity").relations.related).toContainEqual({ scheme: "human-work", slug: "dignity", label: "dignity" });
    expect(conceptGraph(db).relations.filter((r) => r.from === "dignity" && r.to === "dignity")).toEqual([]);
  });
});

describe("a hold in one scheme", () => {
  it("doesn't stop the other, is reported for the subscriber, and is accepted by its scheme", async () => {
    const { state, client } = await followed();
    tag("peace-studies:conflict");
    state.changes = [
      { n: 11, kind: "retired", afterTerms: [{ ...peace()[0], status: "retired", replacedBy: [] }] },
      { n: 12, kind: "labelled", afterTerms: [{ ...human()[0], label: "mistreatment" }] },
    ];
    expect(await runTermSync({ db, client, sets: [], scheme: "peace-studies" })).toMatchObject({ outcome: "held", blocked: { at: 11, code: "retire-ambiguous" } });
    expect(await runTermSync({ db, client, sets: [] })).toMatchObject({ outcome: "applied", through: 12 });
    const both = ["human-work", "peace-studies"];
    expect(followedProgress(db, both)).toEqual({ log: "log-1", through: 10, blocked: { at: 11, code: "retire-ambiguous", reason: expect.any(String) }, schemes: both });
    await acceptHeldChange({ db, client, n: 11, repointTo: "dignity", scheme: "peace-studies" });
    expect(searchQuotes(db, { concept: "peace-studies:dignity" }).total).toBe(1);
    expect(followedProgress(db, both)).toMatchObject({ through: 11, blocked: null });
  });
});

describe("the progress reported for both schemes", () => {
  const both = ["human-work", "peace-studies"];

  it("leaves out a scheme that has never bootstrapped", async () => {
    await runTermSync({ db, client: server().client, sets: [], scheme: "human-work" });
    expect(followedProgress(db, both)).toMatchObject({ through: 10, schemes: ["human-work"] });
  });

  it("waits for a scheme that has to bootstrap again, whichever it is", async () => {
    const { client } = await followed();
    for (const scheme of both) {
      clearCursor(db, scheme);
      expect(followedProgress(db, both)).toBeNull();
      await runTermSync({ db, client, sets: [], scheme });
      expect(followedProgress(db, both)).toMatchObject({ through: 10, schemes: both });
    }
  });
});

describe("a scheme renamed in terminology-mcp", () => {
  it("is renamed here", async () => {
    const { state, client } = await followed();
    state.changes = [{ n: 11, kind: "scheme-changed", after: { ...PEACE, label: "Peace and conflict" } } as unknown as Change];
    expect((await runTermSync({ db, client, sets: [], scheme: "peace-studies" })).lines).toEqual(["11 scheme peace-studies: Peace and conflict"]);
    expect(db.prepare("SELECT label FROM schemes ORDER BY id").pluck().all()).toEqual([HUMAN.label, "Peace and conflict"]);
  });
});

describe("a proposal", () => {
  it("goes to human-work, or to the scheme named, with a request id of its own", async () => {
    await followed();
    tag("ceasefire");
    expect(proposal(db, "ceasefire")).toMatchObject({ scheme: "human-work", requestId: "tag:ceasefire" });
    expect(proposal(db, "ceasefire", { scheme: "peace-studies" })).toMatchObject({ scheme: "peace-studies", requestId: "tag:peace-studies:ceasefire" });
  });
});

describe("the public site with two schemes", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-mcp-schemes-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const publish = () => {
    const file = path.join(dir, "public.db");
    buildSnapshot(db, { level: "quotes", notes: false, intro: readIntro("# Quotes"), collections: {}, sets: [], maps: [] }, file);
    return openSnapshot(file);
  };

  it("links each concept to its own page, and keeps human-work's links as they were", async () => {
    await followed();
    tag("peace-studies:conflict");
    const site = await publish();
    const list = (await renderSite(site, "/concepts"))!;
    expect(list).toContain('href="/concepts/conflict"');
    expect(list).toContain('href="/concepts/peace-studies:conflict"');
    const page = (await renderSite(site, "/concepts/peace-studies:conflict"))!;
    expect(page).toContain('href="/collections/peace-studies"');
    expect(page).toContain('href="/concepts/peace-studies:dignity"');
    expect(page).toContain("Everyone deserves dignity.");
    expect((await renderSite(site, "/concepts/conflict"))).not.toContain("Everyone deserves dignity.");
    expect((await renderSite(site, "/sets/peace-studies:harm"))).toContain('href="/concepts/peace-studies:conflict"');
    expect((await site.graph()).relations).toEqual(conceptGraph(db).relations);
  });

  it("doesn't show a scheme with no concepts yet", async () => {
    const { state, client } = server();
    state.terms = human();
    state.sets = [];
    for (const scheme of ["human-work", "peace-studies"]) await runTermSync({ db, client, sets: [], scheme });
    expect((await renderSite(await publish(), "/"))).not.toContain("Peace Studies");
  });
});

describe("the server's loop", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-mcp-loop-"));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

  const sync = async (s: ReturnType<typeof server>, onApplied = () => {}, schemes = "human-work,peace-studies") => {
    const file = path.join(dir, "quotes.db");
    await db.backup(file);
    const env = { QUOTE_TERMS_SYNC: "on", QUOTE_TERMS_SCHEMES: schemes };
    return startTermSync({ file, sets: [], env, client: s.client, onApplied, intervalMs: 3_600_000, wordnet: null });
  };
  const start = async (...args: Parameters<typeof sync>) => (await sync(...args)).status;

  it("follows every scheme, rebuilds once, and reports as one subscriber", async () => {
    const s = server();
    const onApplied = vi.fn();
    const status = await start(s, onApplied);
    await vi.waitFor(() => expect(s.state.reports).toHaveLength(1));
    expect(s.state.reports[0]).toEqual({ log: "log-1", through: 10, label: "Quote MCP", schemes: ["human-work", "peace-studies"], reset: true });
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(status()).toMatchObject({ phase: "ok", through: 10, schemes: { "human-work": { phase: "ok" }, "peace-studies": { phase: "ok" } } });
  });

  it("links tags saved before their concept arrived, without an import", async () => {
    const s = server();
    const quote = tag("conflict transformation");
    tag("peace-studies:conflict");
    expect(getQuote(db, quote).tags.filter((t) => !t.concept)).toHaveLength(2);
    await start(s);
    await vi.waitFor(() => expect(s.state.reports).toHaveLength(1));
    const after = new Database(path.join(dir, "quotes.db"), { readonly: true });
    expect(getQuote(after, quote).tags).toEqual(expect.arrayContaining([
      { tag: "conflict transformation", concept: "peace-studies:conflict-transformation", origin: "person" }, { tag: "peace-studies:conflict", concept: "peace-studies:conflict", origin: "person" },
    ]));
    after.close();
  });

  it("doesn't report the others as all it follows while one has to bootstrap again", async () => {
    const s = await followed();
    clearCursor(db, "peace-studies");
    s.state.down.add("peace-studies");
    const status = await start(s);
    await vi.waitFor(() => expect(status().schemes).toMatchObject({ "human-work": { phase: "ok" }, "peace-studies": { phase: "error" } }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(s.state.reports).toEqual([]);
  });

  it("keeps following one scheme when another fails, and says which", async () => {
    const s = server();
    s.state.down.add("peace-studies");
    const status = await start(s);
    await vi.waitFor(() => expect(s.state.reports).toHaveLength(1));
    expect(s.state.reports[0]).toMatchObject({ through: 10, schemes: ["human-work"] });
    expect(status()).toMatchObject({ phase: "error", error: "unreachable", schemes: { "human-work": { phase: "ok", through: 10 }, "peace-studies": { phase: "error" } } });
  });

  describe("with schemes added on the admin page", () => {
    const names = async (f: SchemeFollower) => (await f.list()).schemes.map((x) => [x.id, x.followed, x.configured]);
    const alone = async () => {
      const s = server();
      s.state.schemes.set("loose", { id: "loose", label: "Loose", slugScope: "siblings", hierarchy: "graph" });
      s.state.schemes.set("markup", { id: "markup", label: "Markup", slugScope: "scheme", hierarchy: "tree" });
      const { status, follower } = await sync(s, () => {}, "human-work");
      await vi.waitFor(() => expect(s.state.reports).toHaveLength(1));
      return { s, status, follower: follower! };
    };

    it("lists only the schemes that suit quotes, brings one that's followed, and remembers it after a restart", async () => {
      const { s, status, follower } = await alone();
      expect(await names(follower)).toEqual([["human-work", true, true], ["peace-studies", false, false]]);
      await follower.follow("peace-studies");
      await vi.waitFor(() => expect(status().schemes["peace-studies"]).toMatchObject({ phase: "ok", through: 10 }));
      await vi.waitFor(() => expect(s.state.reports.at(-1)).toMatchObject({ schemes: ["human-work", "peace-studies"] }));
      expect((await follower.list()).schemes.find((x) => x.id === "peace-studies")).toMatchObject({ terms: 3, followed: true, configured: false });
      const again = startTermSync({ file: path.join(dir, "quotes.db"), sets: [], env: { QUOTE_TERMS_SYNC: "on" }, client: s.client, intervalMs: 3_600_000, wordnet: null });
      expect(Object.keys(again.status().schemes)).toEqual(["human-work", "peace-studies"]);
    });

    it("refuses one that couldn't be brought, and says why", async () => {
      const { status, follower } = await alone();
      await expect(follower.follow("loose")).rejects.toThrow(/unique only among siblings/);
      await expect(follower.follow("nowhere")).rejects.toThrow(/no nowhere scheme/);
      expect(Object.keys(status().schemes)).toEqual(["human-work"]);
    });

    it("stops following one, keeps its concepts, and carries on from there when it's followed again", async () => {
      const { s, status, follower } = await alone();
      await follower.follow("peace-studies");
      await vi.waitFor(() => expect(status().schemes["peace-studies"]).toMatchObject({ phase: "ok" }));
      follower.unfollow("peace-studies");
      expect(Object.keys(status().schemes)).toEqual(["human-work"]);
      await vi.waitFor(() => expect(s.state.reports.at(-1)).toMatchObject({ schemes: ["human-work"] }));
      const store = new Database(path.join(dir, "quotes.db"), { readonly: true });
      expect(findConcept(store, "peace-studies:conflict").slug).toBe("conflict");
      s.state.changes = [{ n: 11, kind: "scheme-changed", after: { ...PEACE, label: "Peace and conflict" } } as unknown as Change];
      await follower.follow("peace-studies");
      await vi.waitFor(() => expect(status().schemes["peace-studies"]).toMatchObject({ phase: "ok", through: 11 }));
      expect(store.prepare("SELECT label FROM schemes WHERE slug = 'peace-studies'").pluck().get()).toBe("Peace and conflict");
      store.close();
      expect(() => follower.unfollow("human-work")).toThrow(/server's settings/);
    });

    it("still lists the followed ones when terminology-mcp can't be reached", async () => {
      const { s, follower } = await alone();
      s.state.down.add("*");
      expect(await follower.list()).toMatchObject({ error: "unreachable", schemes: [{ id: "human-work", label: HUMAN.label, followed: true }] });
    });

    it("makes tags concepts, links their quotes before it answers, and carries on past one that's refused", async () => {
      const quote = tag("silence");
      for (const other of ["taken", "peace-studies:truce", "project:on-curiosity"]) tag(other);
      const s = server();
      const { follower } = await sync(s);
      await vi.waitFor(() => expect(s.state.reports).toHaveLength(1));
      const sent: Record<string, unknown>[] = [];
      s.client.propose = async (body) => {
        if (body.label === "taken") throw new TerminologyError(409, "terminology-mcp POST /api/proposals answered 409: Taken.", { error: "Taken." });
        sent.push(body);
        const n = 10 + sent.length;
        const slug = body.label as string;
        s.state.changes.push({ n, kind: "added", after: term(body.scheme as string, `new_${n}`, slug, { status: "provisional" }) } as unknown as Change);
        return {};
      };
      expect(follower!.followed()).toEqual([{ id: "human-work", label: HUMAN.label }, { id: "peace-studies", label: "Peace Studies" }]);
      const store = new Database(path.join(dir, "quotes.db"), { readonly: true });
      const listed = () => (worklist(store, "unresolved_tags") as unknown as { tags: { tag: string }[] }).tags.map((t) => t.tag).sort();
      expect(listed()).toEqual(["peace-studies:truce", "silence", "taken"]);
      expect(overview(store).queues.unresolved_tags).toBe(3);
      expect(await follower!.propose(["taken", "silence", "peace-studies:truce"], "human-work")).toEqual({ proposed: ["silence", "peace-studies:truce"], failed: [{ tag: "taken", reason: "Taken." }] });
      expect(sent).toMatchObject([{ scheme: "human-work", label: "silence", evidence: { quote } }, { scheme: "peace-studies", label: "truce" }]);
      expect(listed()).toEqual(["taken"]);
      expect(getQuote(store, quote).tags).toEqual(expect.arrayContaining([{ tag: "silence", concept: "silence", origin: "person" }]));
      store.close();
      await expect(follower!.propose(["taken"], "nowhere")).rejects.toThrow(/isn't a scheme followed/);
      const calls = vi.fn(async () => { throw new TerminologyError(0, "unreachable"); });
      s.client.propose = calls;
      expect((await follower!.propose(["taken", "project:on-curiosity"], "human-work")).failed).toEqual([{ tag: "taken", reason: "unreachable" }]);
      expect(calls).toHaveBeenCalledTimes(1);
    });
  });
});
