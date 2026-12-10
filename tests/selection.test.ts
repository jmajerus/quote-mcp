import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { DB } from "../src/db.js";
import { readIntro } from "../src/intro.js";
import { snapshotSite } from "../src/published-sqlite.js";
import { stamp } from "../src/provenance.js";
import { getQuote, searchQuotes } from "../src/queries.js";
import { openingWord, promote, publicChoice, refersBack, refreshSentences, sentenceBounds } from "../src/selection.js";
import { openDb } from "../src/db.js";
import { buildSnapshot } from "../src/snapshot.js";
import { publicLabel, renderAdmin, savePromotion, saveReadsAlone } from "../src/web.js";
import { makeStore } from "./fixture.js";

describe("sentenceBounds", () => {
  it("reads a verified quote's bounds from the book text around it, not its shape", () => {
    // A whole clause opening in lowercase, run on from a sentence already begun.
    expect(sentenceBounds("collaboration consists in generating possibility.", { prefix: "In other words, ", suffix: " The second" }))
      .toEqual({ starts: false, ends: true, judged_by: "source" });
    // Capitalized and stopped, and the book agrees.
    expect(sentenceBounds("Hence, eradicating it is hopeless.", { prefix: "the end of it. ", suffix: "\nNext" }))
      .toEqual({ starts: true, ends: true, judged_by: "source" });
    // A capital after a comma is mid-sentence (a name).
    expect(sentenceBounds("Dante appears as blind.", { prefix: "in Part III, ", suffix: " So" }).starts).toBe(false);
  });

  it("takes an abbreviation's stop for one, and a sentence quoted without its stop as whole", () => {
    expect(sentenceBounds("It dates to 4500 B.C.E.", { prefix: "old. ", suffix: " and was lost" }).ends).toBe(false);
    expect(sentenceBounds("It dates to 4500 B.C.E", { prefix: "old. ", suffix: ". Then" }).ends).toBe(true);
    expect(sentenceBounds("are said to date back to around 4500", { prefix: "which ", suffix: " B.C.E. and" }))
      .toEqual({ starts: false, ends: false, judged_by: "source" });
  });

  it("falls back to the words' shape on a side with no book text, and with no anchor", () => {
    expect(sentenceBounds("Top of a page.", { prefix: "", suffix: " More" })).toEqual({ starts: true, ends: true, judged_by: "source" });
    expect(sentenceBounds("“Everyone deserves dignity.”", null)).toEqual({ starts: true, ends: true, judged_by: "shape" });
    expect(sentenceBounds("having become literally blind", null)).toEqual({ starts: false, ends: false, judged_by: "shape" });
    expect(sentenceBounds("… and so it ends.", null).starts).toBe(false);
    expect(sentenceBounds("It trails off …", null).ends).toBe(false);
  });
});

let db: DB;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-selection-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A quote saved as add_quote saves one: by an agent, or with `generative` as given, and its anchor's context. */
function addQuote(text: string, generative: boolean | null, anchor?: { prefix: string; suffix: string }): number {
  const work = db.prepare("SELECT id FROM works LIMIT 1").pluck().get() as number;
  const at = "2026-11-22T00:00:00.000Z";
  const id = db.prepare(`INSERT INTO quotes (kind, work_id, text, text_key, locator_kind, locator, status, grade, created_at, updated_at, provenance)
    VALUES ('quote', ?, ?, ?, 'page', '12', 'verified', 'A', ?, ?, ?) RETURNING id`).pluck()
    .get(work, text, text.toLowerCase(), at, at, JSON.stringify(stamp(generative === true ? "mcp" : generative === false ? "capture" : "zotero", generative, at, null))) as number;
  if (anchor) db.prepare("INSERT INTO quote_origins (kind, ref, quote_id, raw, imported_at) VALUES ('agent', ?, ?, ?, ?)").run(`r${id}`, id, JSON.stringify({ anchor: { ...anchor, text } }), at);
  refreshSentences(db);
  return id;
}

let built = 0;
function publicIds(): number[] {
  const file = path.join(dir, `public-${built++}.db`);
  buildSnapshot(db, { level: "quotes", notes: false, intro: readIntro("# Quotes"), collections: {}, sets: [], maps: [] }, file);
  const snap = new Database(file, { readonly: true });
  try {
    return snap.prepare("SELECT id FROM records ORDER BY id").pluck().all() as number[];
  } finally {
    snap.close();
  }
}

beforeEach(() => {
  db = makeStore();
});

describe("the public site's choice", () => {
  it("holds back an agent's quote, whole sentence or not, until a person promotes it", () => {
    const whole = addQuote("Collaboration is a practice.", true, { prefix: "art. ", suffix: " Then" });
    const part = addQuote("having become literally blind", true, { prefix: "Dante appears as ", suffix: ", he" });
    expect(publicIds()).not.toContain(whole);
    expect(publicIds()).not.toContain(part);
    expect(getQuote(db, whole).public).toMatchObject({ shown: false, promoted: null, reason: expect.stringMatching(/generative agent/) });

    const after = promote(db, part, "owner@example.com", { reason: "worth keeping" });
    expect(after).toMatchObject({ shown: true, promoted: { by: "owner@example.com", reason: "worth keeping" } });
    expect(publicIds()).toContain(part);
    expect(publicIds()).not.toContain(whole);
    // Promoting twice changes nothing; taking it back returns it to the rules.
    promote(db, part, "owner@example.com");
    expect(db.prepare("SELECT COUNT(*) FROM history WHERE quote_id = ? AND kind = 'promoted'").pluck().get(part)).toBe(1);
    expect(promote(db, part, "owner@example.com", { undo: true })).toMatchObject({ shown: false, promoted: null });
    expect(publicIds()).not.toContain(part);
  });

  it("holds back part of a sentence nobody is known to have saved, but not a person's own choice", () => {
    const unknownPart = addQuote("collaboration consists in generating possibility.", null, { prefix: "In other words, ", suffix: " The" });
    const unknownWhole = addQuote("Collaboration consists in generating possibility.", null, { prefix: "here. ", suffix: " The" });
    const personsPart = addQuote("consists in generating possibility", false, { prefix: "collaboration ", suffix: ". The" });
    const ids = publicIds();
    expect(ids).not.toContain(unknownPart);
    expect(ids).toContain(unknownWhole);
    expect(ids).toContain(personsPart);
    expect(publicChoice(db, unknownPart)).toMatchObject({ shown: false, sentence: { starts: false, ends: true, judged_by: "source" }, reason: expect.stringMatching(/begins mid-sentence/) });
  });

  it("keeps the quotes the fixture's people saved, and the works they cite", () => {
    const before = publicIds();
    addQuote("an agent's fragment", true);
    expect(publicIds()).toEqual(before);
  });

  it("shows the choice on the admin page, and promotes from its button under the signed-in person", () => {
    const id = addQuote("having become literally blind", true);
    let html = renderAdmin(db, `/admin/quotes/${id}`, new URLSearchParams())!;
    expect(html).toMatch(/<span class="kind held" title="Saved by a generative agent[^"]*">private · saved by an agent<\/span> Saved by a generative agent/);
    expect(html).toContain(`action="/admin/quotes/${id}/promote"><button>Promote</button>`);
    expect(savePromotion(db, `/admin/quotes/${id}/promote`, new URLSearchParams(), "owner@example.com")).toEqual({ redirect: `/admin/quotes/${id}` });
    html = renderAdmin(db, `/admin/quotes/${id}`, new URLSearchParams())!;
    expect(html).toMatch(/<span class="kind" title="Promoted by owner@example.com.">promoted<\/span> Promoted by owner@example.com/);
    expect(html).toContain("Take back</button>");
    savePromotion(db, `/admin/quotes/${id}/promote`, new URLSearchParams({ undo: "1" }), "owner@example.com");
    expect(publicChoice(db, id).shown).toBe(false);
    expect(savePromotion(db, "/admin/quotes/1/edit", new URLSearchParams(), "x")).toBeNull();
  });

  it("keeps each quote's sentence check, clears it when the text or anchor changes, and holds an unchecked quote back", () => {
    const id = addQuote("Collaboration consists in generating possibility.", null, { prefix: "here. ", suffix: " The" });
    expect(publicChoice(db, id)).toMatchObject({ shown: true, sentence: { starts: true, ends: true, judged_by: "source" } });

    // The book's text before it changes: the words now run on from a sentence already begun.
    db.prepare("UPDATE quote_origins SET raw = ? WHERE quote_id = ?").run(JSON.stringify({ anchor: { prefix: "In other words, ", suffix: " The" } }), id);
    expect(publicChoice(db, id)).toMatchObject({ shown: false, held: "unchecked", sentence: null });
    // The snapshot, built from a store open for writing, checks it first, and leaves it out as part of a sentence.
    expect(publicIds()).not.toContain(id);
    expect(publicChoice(db, id)).toMatchObject({ shown: false, held: "fragment", sentence: { starts: false } });

    db.prepare("UPDATE quotes SET text = 'Consists in generating possibility.' WHERE id = ?").run(id);
    expect(publicChoice(db, id).held).toBe("unchecked");
    expect(refreshSentences(db)).toBe(1);
    expect(refreshSentences(db, { all: true })).toBe(0);

    // A person's quote, or a promoted one, is shown whatever its words are, so a pending check doesn't hold it back.
    const persons = addQuote("Consists in generating possibility.", false);
    db.prepare("UPDATE quotes SET text = 'consists in generating' WHERE id = ?").run(persons);
    expect(db.prepare("SELECT sentence FROM quotes WHERE id = ?").pluck().get(persons)).toBeNull();
    expect(publicChoice(db, persons)).toMatchObject({ shown: true, held: null });
  });

  it("filters the quote list by whether the public site shows a record, and by tag", () => {
    const agents = addQuote("having become literally blind", true);
    const persons = addQuote("Collaboration consists in generating possibility.", false);
    db.prepare("INSERT INTO quote_tags (quote_id, tag, origin) VALUES (?, 'blindness', 'manual')").run(agents);
    const ids = (shown?: boolean) => searchQuotes(db, { public: shown, limit: 100 }).quotes.map((q) => q.id);
    expect(ids(false)).toContain(agents);
    expect(ids(false)).not.toContain(persons);
    expect(ids(true)).toContain(persons);
    expect(ids(true)).not.toContain(agents);
    expect(searchQuotes(db, { public: false }).total + searchQuotes(db, { public: true }).total).toBe(searchQuotes(db, {}).total);

    // A record tagged private is held back too, for its own reason, and promoting doesn't override the tag.
    const tagged = addQuote("Everyone deserves dignity.", false);
    db.prepare("INSERT INTO quote_tags (quote_id, tag, origin) VALUES (?, 'Private', 'zotero')").run(tagged);
    expect(ids(false)).toContain(tagged);
    expect(publicChoice(db, tagged)).toMatchObject({ shown: false, held: "tagged" });
    expect(publicChoice(db, agents)).toMatchObject({ shown: false, held: "agent" });
    expect(publicChoice(db, persons)).toMatchObject({ shown: true, held: null });
    promote(db, tagged, "owner@example.com");
    expect(publicChoice(db, tagged)).toMatchObject({ shown: false, held: "tagged" });
    expect(publicIds()).not.toContain(tagged);
    expect(renderAdmin(db, `/admin/quotes/${tagged}`, new URLSearchParams())).not.toContain("<button>Promote</button>");

    const all = renderAdmin(db, "/admin/quotes", new URLSearchParams({ public: "hidden" }))!;
    expect(all).toContain("private · tagged private</span>");
    expect(all).toContain('<span class="status"><span class="kind" title="Saved by a generative agent">agent</span><span class="kind held"');
    // Promoted, an agent's record still says an agent saved it, and that a person promoted it.
    promote(db, agents, "owner@example.com");
    const shown = renderAdmin(db, "/admin/quotes", new URLSearchParams({ public: "shown", tag: "blindness" }))!;
    expect(shown).toMatch(/>agent<\/span><span class="kind" title="Promoted by owner@example.com.">promoted<\/span>/);
    promote(db, agents, "owner@example.com", { undo: true });

    // Concepts come first, then other tags, though a tag sorts before them by name, and the status badges come last.
    const dignity = db.prepare("SELECT id FROM concepts WHERE slug = 'dignity'").pluck().get() as number;
    db.prepare("INSERT INTO quote_tags (quote_id, tag, concept_id, origin) VALUES (?, 'dignity', ?, 'manual'), (?, 'aaa:project', NULL, 'manual')").run(agents, dignity, agents);
    const card = renderAdmin(db, "/admin/quotes", new URLSearchParams({ tag: "blindness" }))!;
    const at = (s: string) => card.indexOf(s);
    expect(at(">dignity</a>")).toBeGreaterThan(-1);
    expect(at(">dignity</a>")).toBeLessThan(at(">aaa:project</a>"));
    expect(at(">aaa:project</a>")).toBeLessThan(at(">blindness</a>"));
    expect(at(">blindness</a>")).toBeLessThan(at('<span class="status">'));

    const html = renderAdmin(db, "/admin/quotes", new URLSearchParams({ public: "hidden", tag: "blindness" }))!;
    expect(html).toContain(`href="/admin/quotes/${agents}"`);
    expect(html).not.toContain(`href="/admin/quotes/${persons}"`);
    expect(html).toContain('<input name="tag" placeholder="Tag" value="blindness"');
    expect(html).toContain('<input type="radio" name="public" value="hidden" checked> Private');
  });
});

describe("the admin's public labels", () => {
  it("say what the built site shows, what changes at the next build, and tint only what the site shows with its words", () => {
    const person = addQuote("Collaboration consists in generating possibility.", false);
    const agent = addQuote("having become literally blind", true);
    const promoted = addQuote("Dante appears as blind.", true);
    promote(db, promoted, "owner@example.com");
    const note = addQuote("A thought of my own.", false);
    db.prepare("UPDATE quotes SET kind = 'note', comment = text WHERE id = ?").run(note);
    const file = path.join(dir, `labels-${built++}.db`);
    const build = (level: "quotes" | "catalogue") => buildSnapshot(db, { level, notes: false, intro: readIntro("# Quotes"), collections: {}, sets: [], maps: [] }, file);
    build("quotes");
    const site = snapshotSite(file);
    const label = (id: number) => publicLabel(db.prepare("SELECT id, kind, status FROM quotes WHERE id = ?").get(id) as { id: number; kind: string; status: string }, publicChoice(db, id), site());

    expect(label(person)).toMatchObject({ label: "public", private: false, tint: true });
    expect(label(promoted)).toMatchObject({ label: "public · promoted", tint: true });
    expect(label(agent)).toMatchObject({ label: "private · saved by an agent", private: true, tint: false });
    expect(label(note)).toMatchObject({ label: "private · a note: the site doesn't share notes", title: expect.stringMatching(/doesn't share notes/) });

    // Changes since the build: tagged private leaves, a promotion joins, and each says when the site was built.
    db.prepare("INSERT INTO quote_tags (quote_id, tag, origin) VALUES (?, 'private', 'manual')").run(person);
    promote(db, agent, "owner@example.com");
    expect(label(person)).toMatchObject({ label: "public · leaves at the next build: tagged private", tint: true, title: expect.stringMatching(/The public site was built/) });
    expect(label(agent)).toMatchObject({ label: "private · promoted: joins at the next build", private: true, tint: false });
    const list = renderAdmin(db, "/admin/quotes", new URLSearchParams(), [], null, site())!;
    expect(list).toContain('<div class="result public">');
    expect(list).toContain("private · promoted: joins at the next build</span>");

    // At the catalogue level the site shows no quote's words, so every record reads as private and nothing is tinted.
    build("catalogue");
    for (const id of [person, agent, promoted, note]) expect(label(id)).toMatchObject({ label: "private · the public site shows no quotes' words", private: true, tint: false });
    expect(label(person)!.title).toMatch(/catalogue level.*Held back too/);
    expect(label(agent)!.title).not.toMatch(/Held back too/);
    expect(renderAdmin(db, "/admin/quotes", new URLSearchParams(), [], null, site())).not.toContain('class="result public"');
  });
});

describe("a quote's opening word that points back", () => {
  it("is a referring word first, as written, unless a bracketed clarification follows it", () => {
    expect(refersBack("It involves recognizing how alienation sets us free.")).toBe("It");
    expect(refersBack("“This is the point,” she said.")).toBe("This");
    expect(refersBack("However, the reverse holds.")).toBe("However");
    expect(refersBack("*They* were wrong.")).toBe("They");
    expect(refersBack("It [avoiding this threat] involves recognizing…")).toBeNull();
    expect(refersBack("[Avoiding this threat] involves recognizing…")).toBeNull();
    // With emphasis on the word too.
    expect(refersBack("*It* [avoiding this threat] involves recognizing…")).toBeNull();
    expect(refersBack("**It** [avoiding this threat] involves recognizing…")).toBeNull();
    expect(refersBack("*Those* who question the legitimacy of the corporation…")).toBeNull();
    expect(refersBack("Avoiding this threat requires changing our relationship to alienation.")).toBeNull();
    expect(refersBack("Italy is a peninsula.")).toBeNull();
    expect(refersBack("… and it ends.")).toBeNull();
    // An "it" that stands for the clause after it, and the head of a relative clause, point to nothing before.
    expect(refersBack("It's hard to forgive someone who is abusive. It's even harder…")).toBeNull();
    expect(refersBack("It is one of the tragedies of many organizations that the people…")).toBeNull();
    expect(refersBack("It turns out that a surprisingly high percentage of jobs are idiosyncratic.")).toBeNull();
    expect(refersBack("It is only as alienated beings that we can find ourselves where we aren’t.")).toBeNull();
    expect(refersBack("It's absurd! We don't want for evidence that…")).toBe("It");
    expect(refersBack("Those who question the legitimacy of the corporation…")).toBeNull();
    expect(refersBack("That which can be told about an individual…")).toBeNull();
    expect(refersBack("Those were the days.")).toBe("Those");
  });

  it("doesn't hold a quote back from the public site, and isn't shown to agents as a flag", () => {
    const id = addQuote("It involves recognizing how alienation is what sets us free.", false, { prefix: "the end. ", suffix: " Next" });
    expect(publicChoice(db, id)).toMatchObject({ shown: true, sentence: { starts: true, ends: true, judged_by: "source" } });
    expect(JSON.stringify(getQuote(db, id))).not.toContain("refers_back");
    expect(openingWord(db, id)).toBe("It");
  });

  it("shows on the quote page with a button that takes it off the worklist", () => {
    const id = addQuote("They were wrong about everything.", false);
    expect(openingWord(db, id)).toBe("They");
    expect(renderAdmin(db, `/admin/quotes/${id}`, new URLSearchParams())).toContain(`action="/admin/quotes/${id}/reads-alone"><button>Reads on its own</button>`);
    expect(saveReadsAlone(db, `/admin/quotes/${id}/reads-alone`, "owner@example.com")).toEqual({ redirect: `/admin/quotes/${id}` });
    expect(openingWord(db, id)).toBeNull();
    expect(renderAdmin(db, `/admin/quotes/${id}`, new URLSearchParams())).not.toContain("/reads-alone");
    expect(getQuote(db, id).history).toContainEqual(expect.objectContaining({ kind: "reads_alone", actor: "owner@example.com" }));
    expect(saveReadsAlone(db, "/admin/quotes/999999/reads-alone", "owner@example.com")).toMatchObject({ status: 400 });
  });

  it("is checked again on opening a store whose sentence checks were made before it was kept", () => {
    const file = path.join(dir, "before-refers-back.db");
    const old = openDb(file);
    const at = "2026-11-22T00:00:00.000Z";
    const work = old.prepare("INSERT INTO works (title, match, created_at, updated_at) VALUES ('W', 'unmatched', ?, ?) RETURNING id").pluck().get(at, at) as number;
    const id = old.prepare(`INSERT INTO quotes (kind, work_id, text, text_key, status, created_at, updated_at, sentence)
      VALUES ('quote', ?, 'It runs on.', 'itrunson', 'transcribed', ?, ?, ?) RETURNING id`).pluck()
      .get(work, at, at, JSON.stringify({ starts: true, ends: true, judged_by: "shape" })) as number;
    old.close();
    const db2 = openDb(file);
    try {
      expect(JSON.parse(db2.prepare("SELECT sentence FROM quotes WHERE id = ?").pluck().get(id) as string)).toEqual({ starts: true, ends: true, judged_by: "shape", refers_back: "It" });
    } finally {
      db2.close();
    }
  });
});
