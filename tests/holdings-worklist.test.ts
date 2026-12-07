import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { forgetWaiting, holdingsConfig, waitingForQuotes } from "../src/holdings-worklist.js";
import { serveHttp } from "../src/server.js";

const TRASHED = {
  check: "items-exist", label: "A feed names a Zotero item that isn't there", owner: "quote-mcp", severity: "fail", ref: "quote:545",
  detail: "quote-mcp work 545 names users/827407/RPSP884H, which is in Zotero's trash.",
  fix: "Restore the item from Zotero's trash, or match the work to another item in quote-mcp.", first_seen: "2026-11-09T05:39:44.521Z",
  target: { service: "quote-mcp", id: "545" },
};

let db: DB;

beforeEach(() => {
  forgetWaiting();
  db = openDb(":memory:");
  const work = db.prepare("INSERT INTO works (id, title, match, created_at, updated_at) VALUES (?, ?, 'zotero', 'x', 'x')");
  work.run(545, "Shame & Guilt: Masters of Disguise");
  work.run(600, "Another Work");
  const quote = db.prepare("INSERT INTO quotes (work_id, text, text_key, status, created_at, created_by, updated_at) VALUES (?, ?, ?, 'verified', 'x', 'x', 'x')");
  quote.run(545, "Shame hides.", "shame hides");
  quote.run(600, "Guilt speaks.", "guilt speaks");
  // Work 31 was absorbed into 600 by rematch: its old id is an origin of 600.
  db.prepare("INSERT INTO work_origins (kind, ref, work_id) VALUES ('work', '31', 600)").run();
});

afterEach(() => db.close());

const answering = (body: unknown, status = 200) => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

describe("holdings-mcp's worklist for quote-mcp", () => {
  it("ties each item to its work here, with what to do", async () => {
    const other = { check: "something-new", label: "", severity: "warn", ref: "quote:31", detail: "A detail.", fix: "Do the thing." };
    const { calls, fetchImpl } = answering({ owner: "quote-mcp", count: 2, worklist: "http://holdings/worklist?owner=quote-mcp", items: [TRASHED, other] });
    const w = await waitingForQuotes(db, "http://holdings", fetchImpl);
    expect(calls).toEqual(["http://holdings/api/worklist?owner=quote-mcp"]);
    expect(w.error).toBeUndefined();
    expect(w.worklist).toBe("http://holdings/worklist?owner=quote-mcp");
    expect(w.items[0]).toMatchObject({ check: "items-exist", work: { id: 545 }, severity: "fail" });
    expect(w.items[0].action).toMatch(/Restore Zotero item RPSP884H from Zotero's trash, or run quote-mcp rematch/);
    // No target: the work from the ref, found through the origin an absorbed work left; holdings' fix for a check this server doesn't know.
    expect(w.items[1]).toMatchObject({ label: "something-new", work: { id: 600, title: "Another Work" }, action: "Fix: Do the thing." });
  });

  it("asks holdings-mcp at most once a minute", async () => {
    const { calls, fetchImpl } = answering({ items: [TRASHED] });
    await waitingForQuotes(db, "http://holdings", fetchImpl);
    await waitingForQuotes(db, "http://holdings", fetchImpl);
    expect(calls).toHaveLength(1);
  });

  it("shares one read among requests that arrive while it's under way", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      await gate;
      return new Response(JSON.stringify({ items: [TRASHED] }), { status: 200 });
    }) as unknown as typeof fetch;
    const both = Promise.all([waitingForQuotes(db, "http://holdings", fetchImpl), waitingForQuotes(db, "http://holdings", fetchImpl)]);
    release();
    const [a, b] = await both;
    expect(calls).toBe(1);
    expect(a.items).toHaveLength(1);
    expect(b.items).toHaveLength(1);
    await waitingForQuotes(db, "http://holdings", fetchImpl);
    expect(calls).toBe(1);
  });

  it("says so when holdings-mcp can't be read", async () => {
    const w = await waitingForQuotes(db, "http://holdings", answering({ error: "down" }, 503).fetchImpl);
    expect(w.items).toEqual([]);
    expect(w.error).toMatch(/holdings-mcp couldn't be read \(it answered 503\)/);
    forgetWaiting();
    const thrown = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect((await waitingForQuotes(db, "http://holdings", thrown)).error).toMatch(/fetch failed/);
  });

  it("is on by default and off with HOLDINGS_BASE=off", () => {
    expect(holdingsConfig({})).toEqual({ baseUrl: "http://holdings-mcp.localdomain:8000" });
    expect(holdingsConfig({ HOLDINGS_BASE: "http://h:1/" })).toEqual({ baseUrl: "http://h:1" });
    expect(holdingsConfig({ HOLDINGS_BASE: "off" })).toBeNull();
  });
});

describe("the admin pages", () => {
  async function listen(handler: http.RequestListener): Promise<{ server: http.Server; base: string }> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  it("list what's waiting on the home, and a work's own items on its quotes", async () => {
    let holdingsAnswer: unknown = { items: [TRASHED] };
    const holdings = await listen((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(holdingsAnswer)));
    const server = await serveHttp(db, { host: "127.0.0.1", port: 0, holdings: { baseUrl: holdings.base } });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const home = await (await fetch(`${base}/admin`)).text();
      expect(home).toContain("Waiting for quote-mcp (1)");
      expect(home).toContain('href="/admin/quotes?work=545"');
      expect(home).toContain("which is in Zotero&#39;s trash");
      expect(home).toContain('href="/admin/holdings-worklist"');
      const work = await (await fetch(`${base}/admin/quotes?work=545`)).text();
      expect(work).toContain("Waiting on this work");
      expect(work).toContain("run quote-mcp rematch");
      expect(await (await fetch(`${base}/admin/quotes?work=600`)).text()).not.toContain("Waiting on this work");
      const json = await (await fetch(`${base}/admin/waiting?work=545`)).json() as { items: { ref: string }[] };
      expect(json.items.map((i) => i.ref)).toEqual(["quote:545"]);
      // An absorbed work's old id finds the work it's part of now; an unknown id, nothing.
      forgetWaiting();
      const later = { ...TRASHED, ref: "quote:31", target: undefined };
      holdingsAnswer = { items: [TRASHED, later] };
      const old = await (await fetch(`${base}/admin/waiting?work=31`)).json() as { items: { ref: string }[] };
      expect(old.items.map((i) => i.ref)).toEqual(["quote:31"]);
      expect((await (await fetch(`${base}/admin/waiting?work=999`)).json() as { items: unknown[] }).items).toEqual([]);
      const away = await fetch(`${base}/admin/holdings-worklist`, { redirect: "manual" });
      expect(away.status).toBe(302);
      expect(away.headers.get("location")).toBe(`${holdings.base}/worklist?owner=quote-mcp`);
      // Reached by its name alone, holdings-mcp is reached by its own.
      const named = await new Promise<http.IncomingMessage>((resolve) => http.get(`${base}/admin/holdings-worklist`, { headers: { host: "quote-mcp" } }, resolve));
      expect(named.headers.location).toBe("http://holdings-mcp/worklist?owner=quote-mcp");
    } finally {
      server.close();
      holdings.server.close();
    }
  });

  it("show one line when holdings-mcp can't be read, and nothing when nothing waits", async () => {
    const holdings = await listen((_req, res) => res.writeHead(500).end());
    const server = await serveHttp(db, { host: "127.0.0.1", port: 0, holdings: { baseUrl: holdings.base } });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const home = await (await fetch(`${base}/admin`)).text();
      expect(home).toContain("holdings-mcp couldn&#39;t be read (it answered 500)");
      expect(home).not.toContain("Waiting for quote-mcp");
      expect(home).toContain("Last import");
      forgetWaiting();
      const none = await serveHttp(db, { host: "127.0.0.1", port: 0 });
      const html = await (await fetch(`http://127.0.0.1:${(none.address() as AddressInfo).port}/admin`)).text();
      none.close();
      expect(html).not.toMatch(/Waiting for|holdings-mcp/);
    } finally {
      server.close();
      holdings.server.close();
    }
  });
});
