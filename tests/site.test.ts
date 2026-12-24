import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DB } from "../src/db.js";
import Database from "better-sqlite3";
import { readIntro } from "../src/intro.js";
import type { Published } from "../src/published.js";
import { openSnapshot, snapshotReader } from "../src/published-sqlite.js";
import { servePublic, serveHttp } from "../src/server.js";
import type { ConceptSet } from "../src/sets.js";
import { bibtex, plainText, quoteHtml } from "../src/public.js";
import { renderSite } from "../src/site.js";
import { type SnapshotOptions, buildSnapshot, readMapsFile } from "../src/snapshot.js";
import { PRIVATE_NOTE, QUOTED, SHARED_NOTE, makeStore } from "./fixture.js";

let db: DB;
let mapDir: string;
const servers: http.Server[] = [];

const SETS: ConceptSet[] = [{ slug: "harm", scheme: "human-work", label: "Harm", description: "Abuse and what it includes", concepts: ["abuse"], narrower: ["abuse"] }];
let built = 0;

/** A snapshot of the test store with these settings, opened as the public pages read it. */
async function site(rest: Partial<SnapshotOptions> = {}): Promise<Published> {
  const file = path.join(mapDir, `public-${built++}.db`);
  buildSnapshot(db, { level: "catalogue", notes: false, intro: readIntro("# Work quotes\n\nQuotes about work."), collections: {}, sets: SETS, maps: readMapsFile(mapDir), ...rest }, file);
  return openSnapshot(file);
}

async function start(options: Partial<SnapshotOptions> | null, publicPort = true) {
  const published = options && (await site(options));
  const base = { host: "127.0.0.1", port: 0, mapDir, sets: SETS, snapshot: published ? async () => published : undefined };
  const url = (server: http.Server) => {
    const a = server.address();
    return `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
  };
  const lan = await serveHttp(db, base);
  servers.push(lan);
  if (!publicPort) return { lan: url(lan), pub: "" };
  const pub = await servePublic(base);
  servers.push(pub);
  return { lan: url(lan), pub: url(pub) };
}

beforeAll(() => {
  db = makeStore();
  mapDir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-mcp-site-"));
  fs.writeFileSync(path.join(mapDir, "maps.json"), JSON.stringify([{ name: "human-work", title: "Human work", description: "The 2014 diagram", scheme: "human-work" }]));
});

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  fs.rmSync(mapDir, { recursive: true, force: true });
});

const workId = (title: string) => db.prepare("SELECT id FROM works WHERE title LIKE ?").pluck().get(`${title}%`) as number;
const pages = () => ["/", "/concepts", "/concepts/abuse", "/concepts/mobbing", "/concepts/dignity", "/sets/harm", "/works", `/works/${workId("Mobbing")}`, `/works/${workId("A Book")}`];

describe("the introduction", () => {
  it("takes the title from the first heading and renders a little Markdown", async () => {
    const intro = readIntro("# My quotes\n\nFrom **books**, with *pages*.\nSee [the maps](/map/).\n\n## Where\n\n- one\n- two");
    expect(intro.title).toBe("My quotes");
    expect(intro.html).toBe('<p>From <strong>books</strong>, with <em>pages</em>. See <a href="/map/">the maps</a>.</p>\n<h2>Where</h2>\n<ul><li>one</li><li>two</li></ul>');
  });

  it("escapes HTML and links only safe addresses", async () => {
    const intro = readIntro('<script>x</script> [bad](javascript:alert(1)) [ok](https://example.org/a)');
    expect(intro.title).toBe("Quotes");
    expect(intro.html).not.toContain("<script>");
    expect(intro.html).not.toContain('href="javascript');
    expect(intro.html).toContain('<a href="https://example.org/a">ok</a>');
  });
});

describe("the catalogue level", () => {
  it("shows the front page: introduction, counts, maps, sets, and ways to browse", async () => {
    const html = (await renderSite(await site(), "/"))!;
    expect(html).toContain("<h1>Work quotes</h1>");
    expect(html).toContain("<p>Quotes about work.</p>");
    expect(html).toContain("3 quotes from 2 works, tagged with 3 concepts.");
    expect(html).toContain('href="/map/human-work/"');
    expect(html).toContain('href="/sets/harm"');
  });

  it("lists concepts, sets, and works, with counts of public quotes only", async () => {
    expect((await renderSite(await site(), "/concepts/abuse"))).toContain("2 quotes, with its narrower concepts");
    expect((await renderSite(await site(), "/concepts/abuse"))).toContain('href="/map/human-work/#/concept/abuse"');
    expect((await renderSite(await site(), "/concepts/mobbing"))).toContain("In <a href=\"/sets/harm\">Harm</a>");
    expect((await renderSite(await site(), "/sets/harm"))).toMatch(/abuse<\/a> <span class="count">1<\/span>.*mobbing<\/a> <span class="count">1<\/span>/s);
    const works = (await renderSite(await site(), "/works"))!;
    expect(works.indexOf("Davenport")).toBeLessThan(works.indexOf("Doe"));
    expect((await renderSite(await site(), `/works/${workId("Mobbing")}`))).toContain("2 quotes");
  });

  it("shows no quoted text and no notes", async () => {
    for (const p of pages()) {
      const html = (await renderSite(await site(), p))!;
      for (const words of [...QUOTED, SHARED_NOTE, PRIVATE_NOTE]) expect(html, `${p} shows "${words}"`).not.toContain(words);
    }
  });

  it("answers null or a not-found for what isn't there", async () => {
    expect((await renderSite(await site(), "/nowhere"))).toBeNull();
    await expect(renderSite(await site(), "/concepts/nothing")).rejects.toThrow();
    await expect(renderSite(await site(), "/sets/nothing")).rejects.toThrow();
    await expect(renderSite(await site(), "/works/99999")).rejects.toThrow();
    await expect(site({ level: "none" })).rejects.toThrow(/nothing to publish/);
  });

  it("counts shared notes at the quotes level, but not private ones", async () => {
    expect((await renderSite(await site({ level: "quotes", notes: true }), "/"))).toContain("4 quotes and notes from 2 works");
    expect((await renderSite(await site({ level: "quotes" }), "/"))).toContain("3 quotes from 2 works");
    expect((await renderSite(await site({ level: "catalogue", notes: true }), "/"))).toContain("3 quotes from 2 works");
  });
});

describe("collections", () => {
  // A second scheme, with one concept tagged on the dignity quote, so that quote is in both collections.
  beforeAll(() => {
    const now = new Date().toISOString();
    const scheme = db.prepare("INSERT INTO schemes (slug, label, description, created_at) VALUES ('ethics', 'Ethics', 'Right and wrong', ?)").run(now).lastInsertRowid;
    const concept = db.prepare("INSERT INTO concepts (scheme_id, slug, label, created_at, updated_at) VALUES (?, 'respect', 'respect', ?, ?)").run(scheme, now, now).lastInsertRowid;
    const quote = db.prepare("SELECT id FROM quotes WHERE text LIKE 'Everyone deserves%'").pluck().get();
    db.prepare("INSERT INTO quote_tags (quote_id, tag, concept_id, origin) VALUES (?, 'respect', ?, 'span')").run(quote, concept);
  });
  afterAll(() => {
    db.prepare("DELETE FROM quote_tags WHERE tag = 'respect'").run();
    db.prepare("DELETE FROM concepts WHERE slug = 'respect'").run();
    db.prepare("DELETE FROM schemes WHERE slug = 'ethics'").run();
  });
  const intros = { "human-work": readIntro("# The human side of work\n\nWhat work does to people.\n\nSince 2014.") };

  it("lists the collections on the front page, each with its introduction's first paragraph and counts", async () => {
    const html = (await renderSite(await site({ collections: intros }), "/"))!;
    expect(html).toContain("<h2>Collections</h2>");
    expect(html).toMatch(/href="\/collections\/ethics"><h3>Ethics<\/h3>\s*<p>Right and wrong<\/p><p class="count">1 quote · 1 work · 1 concept<\/p>/);
    expect(html).toMatch(/href="\/collections\/human-work"><h3>The human side of work<\/h3>\s*<p>What work does to people.<\/p><p class="count">3 quotes · 2 works · 3 concepts<\/p>/);
    expect(html).not.toContain("Since 2014");
  });

  it("puts collections in the order they were added, on the front page and in the concept list", async () => {
    for (const path of ["/", "/concepts"]) {
      const html = (await renderSite(await site({ collections: intros }), path))!;
      expect(html.indexOf("<h3>The human side of work")).toBeGreaterThan(0);
      expect(html.indexOf("<h3>The human side of work")).toBeLessThan(html.indexOf("<h3>Ethics"));
    }
  });

  it("lists each collection's concepts in a section of its own", async () => {
    const html = (await renderSite(await site({ collections: intros }), "/concepts"))!;
    expect(html).toContain("4 concepts in 2 collections");
    expect(html).toMatch(/<a class="card" href="#in-ethics"><h3>Ethics<\/h3><p>1 concept<\/p>/);
    const [work, ethics] = html.slice(html.indexOf('<h2 id="in-human-work">')).split('<h2 id="in-ethics">Ethics</h2>');
    expect(work).toContain('id="human-work-D"');
    expect(work).not.toContain("respect");
    expect(ethics).toMatch(/<a href="#ethics-R">R<\/a>.*<h3 id="ethics-R">R<\/h3><ul><li><a href="\/concepts\/ethics:respect">respect<\/a>/s);
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect((await renderSite(await site(), "/concepts", new URLSearchParams("collection=ethics")))).not.toContain('id="in-ethics"');
  });

  it("gives each collection a page with its own maps, sets, and filtered lists", async () => {
    const work = (await renderSite(await site({ collections: intros }), "/collections/human-work"))!;
    expect(work).toContain("<h1>The human side of work</h1>");
    expect(work).toContain("Since 2014");
    expect(work).toContain('href="/map/human-work/"');
    expect(work).toContain('href="/sets/harm"');
    expect(work).toContain('href="/concepts?collection=human-work"');
    const ethics = (await renderSite(await site({ collections: intros }), "/collections/ethics"))!;
    expect(ethics).toContain("<p>Right and wrong</p>");
    expect(ethics).not.toContain("/map/human-work/");
    expect(ethics).not.toContain("/sets/harm");
    const concepts = (await renderSite(await site(), "/concepts", new URLSearchParams("collection=ethics")))!;
    expect(concepts).toContain("respect");
    expect(concepts).not.toContain("mobbing");
    const works = (await renderSite(await site(), "/works", new URLSearchParams("collection=ethics")))!;
    expect(works).toContain("A Book Nobody Filed");
    expect(works).not.toContain("Davenport");
    expect((await renderSite(await site(), "/concepts/respect"))).toContain('href="/collections/ethics"');
    await expect(renderSite(await site(), "/collections/nothing")).rejects.toThrow();
    await expect(renderSite(await site(), "/works", new URLSearchParams("collection=nothing"))).rejects.toThrow();
  });
});

describe("one collection", () => {
  it("shows it inline on the front page, under its own heading when it has an introduction", async () => {
    const html = (await renderSite(await site({ collections: { "human-work": readIntro("# The human side of work\n\nWhat work does to people.") } }), "/"))!;
    expect(html).not.toContain("<h2>Collections</h2>");
    expect(html).toContain("<h2>The human side of work</h2>");
    expect(html).toContain('href="/concepts"');
    expect((await renderSite(await site(), "/"))).not.toContain("<h2>The human side of work</h2>");
  });
});

describe("serving the public site", () => {
  it("serves the front page at / on the public port", async () => {
    const { pub } = await start({});
    const res = await fetch(`${pub}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(await res.text()).toContain("<h1>Work quotes</h1>");
    expect((await fetch(`${pub}/concepts/%E0`)).status).toBe(404);
    expect((await fetch(`${pub}/concepts/nothing`)).status).toBe(404);
    expect((await fetch(`${pub}/`, { method: "POST" })).status).toBe(405);
  });

  it("serves the tab icon on the LAN and the public port", async () => {
    const { lan, pub } = await start({});
    for (const base of [lan, pub]) {
      const res = await fetch(`${base}/favicon.png`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
    }
    expect(await (await fetch(`${lan}/admin`)).text()).toContain('<link rel="icon" type="image/png" href="/favicon.png">');
  });

  it("serves only public routes on the public port", async () => {
    const { lan, pub } = await start({});
    for (const p of ["/admin", "/admin/quotes", "/mcp", "/health", "/api/nowhere", "/anything", "/search?q=assault", "/quotes/1"]) {
      expect((await fetch(`${pub}${p}`, { redirect: "manual" })).status, p).toBe(404);
    }
    expect((await fetch(`${pub}/mcp`, { method: "POST", body: "{}" })).status).toBe(404);
    for (const p of ["/api/graph", "/api/concepts/abuse", "/api/sets", "/api/sets/harm"]) expect((await fetch(`${pub}${p}`)).status, p).toBe(200);
    expect((await fetch(`${pub}/map/maps.json`)).status).toBe(200);
    expect((await fetch(`${pub}/api/concepts/abuse/quotes`)).status).toBe(403);
    expect((await fetch(`${lan}/admin`)).status).toBe(200);
  });

  it("never shows the public site on the private port, where / says it's private and links to the rest", async () => {
    const { lan } = await start({});
    const html = await (await fetch(`${lan}/`, { redirect: "manual" })).text();
    expect(html).toContain("<h1>Private server</h1>");
    expect(html).toContain('href="/admin"');
    expect(html).not.toContain("Work quotes");
    expect(html).not.toContain("Preview");
    for (const p of [...pages().slice(1), "/site.json", "/api/public/citekeys"]) expect((await fetch(`${lan}${p}`)).status, p).toBe(404);
  });

  it("serves site.json and the key list on the public port", async () => {
    const { pub } = await start({});
    const site = await (await fetch(`${pub}/site.json`)).json();
    expect(site).toEqual({ version: 1, name: "Work quotes", kind: "quotes", url: pub, level: "catalogue", citekeys: "/api/public/citekeys" });
    expect(await (await fetch(`${pub}/api/public/citekeys`)).json()).toEqual({ citekeys: { davenport1999mobbing: `/works/${workId("Mobbing")}` }, zotero_keys: { "users/1/MOBB0001": `/works/${workId("Mobbing")}` } });
    const proxied = await (await fetch(`${pub}/site.json`, { headers: { "x-forwarded-proto": "https", "x-forwarded-host": "quotes.example.org" } })).json();
    expect(proxied.url).toBe("https://quotes.example.org");
    // Cacheable, and revalidated against the snapshot's hash.
    const first = await fetch(`${pub}/api/public/citekeys`);
    expect(first.headers.get("cache-control")).toBe("public, max-age=60");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]{20}"$/);
    expect((await fetch(`${pub}/site.json`, { headers: { "if-none-match": etag } })).status).toBe(304);
  });

  it("links / to the preview and the public site, and marks the preview only when the Worker is the site", async () => {
    const published = await site();
    const status = (phase: "off" | "ok") => () => ({ phase, pending: 0, shipped_at: null, error: null, at: null });
    const base = { host: "127.0.0.1", port: 0, mapDir, sets: SETS, snapshot: async () => published, previewPort: 8001, publicUrl: "https://quotes.example.org" };
    const at = (s: http.Server) => `http://127.0.0.1:${(s.address() as import("node:net").AddressInfo).port}/`;
    const home = await serveHttp(db, base);
    const worker = await servePublic({ ...base, replica: status("ok") });
    const alone = await servePublic({ ...base, replica: status("off") });
    servers.push(home, worker, alone);
    const html = await (await fetch(at(home))).text();
    expect(html).toContain('href="http://127.0.0.1:8001/"');
    expect(html).toContain('href="https://quotes.example.org"');
    expect(await (await fetch(at(worker))).text()).toContain("Preview: the LAN copy");
    expect(await (await fetch(at(alone))).text()).not.toContain("Preview: the LAN copy");
  });

  it("is private at / with no public site too, and refuses a preview", async () => {
    const { lan } = await start(null, false);
    expect(await (await fetch(`${lan}/`)).text()).toContain("<h1>Private server</h1>");
    expect((await fetch(`${lan}/concepts`)).status).toBe(404);
    expect(() => servePublic({ host: "127.0.0.1", port: 0 })).toThrow(/QUOTE_PUBLIC/);
  });
});

describe("old-site markup in quote text", () => {
  it("shows a [bib] marker as a Pandoc citekey and renders paired asterisks as emphasis", async () => {
    expect(plainText("Ryan and Oestreich [bib]Ryan1991[/bib], in their study")).toBe("Ryan and Oestreich [@Ryan1991], in their study");
    expect(plainText("The Player Piano[bib]Vonnegut1952[/bib].")).toBe("The Player Piano[@Vonnegut1952].");
    expect(quoteHtml('Choice is the basis *if* relationships are <equal> and "*loyal*" too')).toBe('Choice is the basis <em>if</em> relationships are &lt;equal&gt; and &quot;<em>loyal</em>&quot; too');
    expect(quoteHtml("in *Organizational America* (1979)")).toBe("in <em>Organizational America</em> (1979)");
    expect(quoteHtml("*Performance appraisals are\nannual")).toBe("*Performance appraisals are\nannual");
    expect(quoteHtml("5 * 3 = 15, 2 * 2")).toBe("5 * 3 = 15, 2 * 2");
  });

  it("shows lines marked > as a block quotation inside the quote", () => {
    expect(quoteHtml("As he said:\n\n> Laugh *at* your <boss>.\n>\n> Then go.\n\nSo there."))
      .toBe('As he said:<blockquote class="inner">Laugh <em>at</em> your &lt;boss&gt;.\n\nThen go.</blockquote>So there.');
    expect(quoteHtml("Two\n\nparagraphs, 5 > 3\n>9")).toBe("Two\n\nparagraphs, 5 &gt; 3\n&gt;9");
  });

  it("writes BibTeX from CSL", async () => {
    expect(bibtex({ type: "book", title: "Mobbing", author: [{ family: "Davenport", given: "Noa" }, { literal: "Civil {Society}" }], issued: { "date-parts": [[1999]] }, publisher: "Civil Society Pub.", ISBN: "9780966480397" }, "davenport1999mobbing"))
      .toBe("@book{davenport1999mobbing,\n  author = {Davenport, Noa and Civil Society},\n  title = {Mobbing},\n  year = {1999},\n  publisher = {Civil Society Pub.},\n  isbn = {9780966480397}\n}");
    expect(bibtex({ title: "A recorded talk", issued: { "date-parts": [[2010]] } }, "POD00001", "podcast"))
      .toBe("@misc{POD00001,\n  title = {A recorded talk},\n  year = {2010},\n  note = {Zotero item type: podcast}\n}");
  });
});

describe("the quotes level", () => {
  const quotes = (rest: Partial<SnapshotOptions> = {}) => site({ level: "quotes", ...rest });
  const id = (fragment: string) => db.prepare("SELECT id FROM quotes WHERE text LIKE ? OR comment LIKE ?").pluck().get(`%${fragment}%`, `%${fragment}%`) as number;

  it("gives each quote a page with its source, concepts, and how to cite it", async () => {
    const html = (await renderSite(await quotes(), `/quotes/${id("emotional assault")}`))!;
    expect(html).toContain("<blockquote>Mobbing is an emotional assault.</blockquote>");
    expect(html).toContain(`<a href="/works/${workId("Mobbing")}"><cite>Mobbing: emotional abuse in the American workplace</cite></a> (1999), p. 40`);
    expect(html).toContain('href="/concepts/mobbing"');
    expect(html).toContain("<code>[@davenport1999mobbing, p. 40]</code>");
    expect(html).toContain("@book{davenport1999mobbing,");
    const unfiled = (await renderSite(await quotes(), `/quotes/${id("deserves dignity")}`))!;
    expect(unfiled).toContain("isn't filed in Zotero");
    expect(unfiled).toContain("@book{work-");
  });

  it("lists quotes on concept, set, and work pages, and the newest on the front page", async () => {
    expect((await renderSite(await quotes(), "/concepts/abuse"))).toMatch(/Mobbing is an emotional assault[\s\S]*Abuse at work rarely|Abuse at work rarely[\s\S]*Mobbing is an emotional assault/);
    expect((await renderSite(await quotes(), "/sets/harm"))).toContain("Abuse at work rarely");
    const work = (await renderSite(await quotes(), `/works/${workId("Mobbing")}`))!;
    expect(work.indexOf("Abuse at work rarely")).toBeLessThan(work.indexOf("Mobbing is an emotional assault"));
    expect(work).toContain("Cite as <code>[@davenport1999mobbing]</code>");
    const front = (await renderSite(await quotes(), "/"))!;
    expect(front).toContain("<h2>Recently added</h2>");
    expect(front).toContain('action="/search"');
  });

  it("links a work's title on its own page to its holdings, not back to the page", async () => {
    const mobbing = workId("Mobbing");
    const bare = (await renderSite(await quotes(), `/works/${mobbing}`))!;
    expect(bare).not.toContain(`href="/works/${mobbing}"`);
    expect(bare).toContain(", <cite>Mobbing: emotional abuse in the American workplace</cite> (1999)");
    const held = (await renderSite(await quotes({ holdings: "https://holdings.example.org" }), `/works/${mobbing}`))!;
    expect(held).not.toContain(`href="/works/${mobbing}"`);
    expect(held).toContain(`href="https://holdings.example.org/?key=quote:${mobbing}"`);
    expect(held).toContain(">Holdings</a>");
    // Elsewhere the title still opens the work's page here.
    expect((await renderSite(await quotes({ holdings: "https://holdings.example.org" }), "/concepts/abuse"))).toContain(`href="/works/${mobbing}"`);
  });

  it("searches what quotes say, a page at a time", async () => {
    const html = (await renderSite(await quotes(), "/search", new URLSearchParams("q=assault")))!;
    expect(html).toContain("<mark>assault</mark>");
    expect(html).toContain("Readable list");
    expect(html).toContain("/search?q=assault&read=1");
    expect(html).toContain("1–1 of 1 quote");
    const reading = (await renderSite(await quotes(), "/search", new URLSearchParams("q=assault&read")))!;
    expect(reading).toContain("<blockquote>Mobbing is an emotional assault.");
    expect(reading).not.toContain("<mark>");
    expect(reading).not.toContain('class="search"');
    expect(reading).toContain('href="/search?q=assault">Change this search</a>');
    expect((await renderSite(await quotes(), "/search", new URLSearchParams("q=forty-five")))).toContain("None yet.");
    expect((await renderSite(await quotes(), "/search", new URLSearchParams('q="')))).toContain("no words to look for");
    expect((await renderSite(await quotes(), "/search"))).not.toContain('class="quotes"');
    const named = (await renderSite(await quotes(), "/search", new URLSearchParams("concept=abuse")))!;
    expect(named).toContain("Abuse at work rarely announces itself.");
    expect(named).not.toContain("Mobbing is an emotional assault.");
    expect(named).toContain('value="exact" checked');
    expect(named).not.toContain('value="narrower" checked');
    expect(named.match(/name="include"/g)).toEqual(['name="include"']);
    const wider = (await renderSite(await quotes(), "/search", new URLSearchParams("concept=abuse&include=exact,narrower")))!;
    expect(wider).toContain("Mobbing is an emotional assault.");
    const opposite = (await renderSite(await quotes(), "/search", new URLSearchParams("concept=abuse&include=opposite")))!;
    expect(opposite).toContain("Everyone deserves dignity.");
    expect(opposite).not.toContain("Abuse at work rarely announces itself.");
    const byAuthor = (await renderSite(await quotes(), "/search", new URLSearchParams("author=Doe")))!;
    expect(byAuthor).toContain("Everyone deserves dignity.");
    expect(byAuthor).not.toContain("Mobbing is an emotional assault.");
    const byWork = (await renderSite(await quotes(), "/search", new URLSearchParams("work=Nobody")))!;
    expect(byWork).toContain("Everyone deserves dignity.");
    expect(byWork).not.toContain("Abuse at work rarely announces itself.");
  });

  it("keeps notes private unless they're shared, and private-tagged notes always", async () => {
    const shared = id(SHARED_NOTE), hidden = id(PRIVATE_NOTE);
    await expect(renderSite(await quotes(), `/quotes/${shared}`)).rejects.toThrow();
    expect((await renderSite(await quotes({ notes: true }), `/quotes/${shared}`))).toContain(SHARED_NOTE);
    await expect(renderSite(await quotes({ notes: true }), `/quotes/${hidden}`)).rejects.toThrow();
    expect((await renderSite(await quotes({ notes: true }), "/search", new URLSearchParams("q=forty-five")))).toContain("1–1 of 1 quote or note");
    const notes = (await renderSite(await quotes({ notes: true }), "/search", new URLSearchParams("kind=note")))!;
    expect(notes).toContain(SHARED_NOTE);
    expect(notes).not.toContain("Mobbing is an emotional assault.");
    expect(notes).toContain('name="kind"');
    expect((await renderSite(await quotes({ notes: true }), "/search", new URLSearchParams("q=harsh")))).toContain("None yet.");
    for (const p of [...pages(), "/search?q=her"]) {
      const [path, query] = p.split("?");
      for (const notes of [false, true]) {
        const html = (await renderSite(await quotes({ notes }), path, new URLSearchParams(query)))!;
        expect(html, p).not.toContain(PRIVATE_NOTE);
        if (!notes) expect(html, p).not.toContain(SHARED_NOTE);
      }
    }
  });

  it("serves the map's quotes on the public port as public records, with public counts", async () => {
    const { pub } = await start({ level: "quotes" });
    const body = await (await fetch(`${pub}/api/concepts/mobbing/quotes`)).json();
    expect(body.total).toBe(1);
    expect(Object.keys(body.quotes[0]).sort()).toEqual(["attribution", "chapter_author", "concepts", "id", "kind", "locator", "text", "work"]);
    expect(body.quotes[0].work).toEqual({ id: workId("Mobbing"), title: "Mobbing: emotional abuse in the American workplace", authors: ["Davenport, Noa"], year: "1999", citekey: "davenport1999mobbing" });
    const concept = await (await fetch(`${pub}/api/concepts/mobbing`)).json();
    expect(concept).toMatchObject({ quotes: 1, quotes_with_narrower: 1 });
    const graph = await (await fetch(`${pub}/api/graph`)).json();
    expect(graph.concepts.find((c: { slug: string }) => c.slug === "mobbing").quotes).toBe(1);
    expect((await fetch(`${pub}/quotes/${id("emotional assault")}`)).status).toBe(200);
    expect((await fetch(`${pub}/quotes/${id(SHARED_NOTE)}`)).status).toBe(404);
  });
});

describe("the public snapshot", () => {
  const options = (rest: Partial<SnapshotOptions> = {}): SnapshotOptions =>
    ({ level: "quotes", notes: false, intro: readIntro("# Work quotes"), collections: {}, sets: SETS, maps: [], ...rest });
  const build = (rest: Partial<SnapshotOptions> = {}) => {
    const file = path.join(mapDir, `check-${built++}.db`);
    const summary = buildSnapshot(db, options(rest), file);
    return { summary, snap: new Database(file, { readonly: true }), file };
  };
  const all = (snap: Database.Database, sql: string) => snap.prepare(sql).all();

  it("holds no words at the catalogue level, only what the pages count", async () => {
    const { snap } = build({ level: "catalogue" });
    expect(all(snap, "SELECT text, note, comment, locator, chapter_author, attribution, pandoc FROM records WHERE text != '' OR note IS NOT NULL OR comment IS NOT NULL OR locator IS NOT NULL OR chapter_author IS NOT NULL OR attribution IS NOT NULL OR pandoc IS NOT NULL")).toEqual([]);
    expect(all(snap, "SELECT * FROM records_fts")).toEqual([]);
    expect(all(snap, "SELECT csl, bibtex FROM works WHERE csl IS NOT NULL OR bibtex IS NOT NULL")).toEqual([]);
    expect(snap.prepare("SELECT COUNT(*) FROM records").pluck().get()).toBe(3);
  });

  it("leaves out notes unless they're shared, and private-tagged notes always", async () => {
    expect(all(build().snap, "SELECT id FROM records WHERE kind = 'note'")).toEqual([]);
    const shared = build({ notes: true }).snap;
    const notes = all(shared, "SELECT note FROM records WHERE kind = 'note'") as { note: string }[];
    expect(notes).toHaveLength(1);
    expect(notes[0].note).toContain(SHARED_NOTE);
    const dump = JSON.stringify(all(shared, "SELECT * FROM records")) + JSON.stringify(all(shared, "SELECT * FROM records_fts"));
    expect(dump).not.toContain(PRIVATE_NOTE);
  });

  it("leaves out unparsed quotes, and has no columns for status, grade, flags, or tags", async () => {
    const id = db.prepare("SELECT id FROM quotes WHERE text LIKE 'Abuse at work%'").pluck().get() as number;
    db.prepare("UPDATE quotes SET status = 'unparsed' WHERE id = ?").run(id);
    try {
      const { snap } = build();
      expect(snap.prepare("SELECT COUNT(*) FROM records WHERE id = ?").pluck().get(id)).toBe(0);
      const columns = (snap.prepare("SELECT name FROM pragma_table_info('records')").pluck().all() as string[]);
      for (const private_ of ["status", "grade", "flags", "suspects", "tags", "source_url", "edited"]) expect(columns).not.toContain(private_);
    } finally {
      db.prepare("UPDATE quotes SET status = 'transcribed' WHERE id = ?").run(id);
    }
  });

  it("tidies the old site's markup and keeps what citing needs", async () => {
    const { snap } = build();
    const r = snap.prepare("SELECT r.text, r.locator, r.pandoc, w.citekey, w.bibtex FROM records r JOIN works w ON w.id = r.work_id WHERE r.text LIKE 'Mobbing is%'").get() as Record<string, string>;
    expect(r).toMatchObject({ text: "Mobbing is an emotional assault.", locator: "p. 40", pandoc: "[@davenport1999mobbing, p. 40]", citekey: "davenport1999mobbing" });
    expect(r.bibtex).toMatch(/^@book\{davenport1999mobbing,/);
  });

  it("gives the same hash for the same content, and a new one when it changes", async () => {
    const a = build().summary.hash, b = build().summary.hash;
    expect(a).toBe(b);
    expect(build({ level: "catalogue" }).summary.hash).not.toBe(a);
    expect(build({ intro: readIntro("# Other title") }).summary.hash).not.toBe(a);
  });

  it("is reread by the preview when a rebuild replaces it", async () => {
    const file = path.join(mapDir, "replaced.db");
    buildSnapshot(db, options({ intro: readIntro("# First") }), file);
    const read = snapshotReader(file);
    expect((await (await read())!.site()).title).toBe("First");
    buildSnapshot(db, options({ intro: readIntro("# Second") }), file);
    expect((await (await read())!.site()).title).toBe("Second");
    expect(await snapshotReader(path.join(mapDir, "missing.db"))()).toBeNull();
  });
});
