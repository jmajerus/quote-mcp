import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolError } from "../src/common.js";
import { serveHttp } from "../src/server.js";
import type { SchemeChoice, SchemeFollower } from "../src/terminology.js";
import { makeStore } from "./fixture.js";

/** /admin/schemes, and the worklist that makes tags concepts: what they show, and what their buttons do. */

const ok = { phase: "ok" as const, through: 10, head: 10, blocked: null, error: null, at: null };
const choice = (id: string, rest: Partial<SchemeChoice> = {}): SchemeChoice => ({ id, label: id, description: "", terms: 3, followed: false, configured: false, status: null, ...rest });
const access = { lanHosts: ["127.0.0.1"] };
let schemes: SchemeChoice[];
let error: string | null;
let follower: SchemeFollower;
let server: Server;
let base: string;

const serve = async (given?: SchemeFollower) => {
  const db = makeStore();
  const add = db.prepare("INSERT INTO quote_tags (quote_id, tag, concept_id, origin) VALUES (1, ?, NULL, 'person')");
  for (const tag of ["silence", "a <tag>", "project:on-curiosity"]) add.run(tag);
  server = await serveHttp(db, { host: "127.0.0.1", port: 0, access, schemes: given });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); });
const show = async () => (await fetch(`${base}/admin/schemes`)).text();
const post = (path: string, headers: Record<string, string> = { origin: base }) => fetch(`${base}${path}`, { method: "POST", headers, redirect: "manual" });

beforeEach(async () => {
  schemes = [choice("human-work", { followed: true, configured: true, status: ok }), choice("peace-studies", { label: "Peace <Studies>" })];
  error = null;
  follower = { list: vi.fn(async () => ({ schemes, error })), follow: vi.fn(async () => {}), unfollow: vi.fn(),
    followed: () => schemes.filter((s) => s.followed).map(({ id, label }) => ({ id, label })),
    propose: vi.fn(async (tags: string[]) => ({ proposed: tags, failed: [] })) };
  await serve(follower);
});
afterEach(close);

it("offers a button only for a scheme that can be followed or stopped", async () => {
  const html = await show();
  expect(html).toContain('action="/admin/schemes/peace-studies/follow"');
  expect(html).toContain("Peace &lt;Studies&gt;");
  for (const no of ["human-work/unfollow", "human-work/follow", "location.reload"]) expect(html).not.toContain(no);
  expect(await (await fetch(`${base}/admin`)).text()).toContain('href="/admin/schemes"');
});

it("follows and stops, only from its own pages", async () => {
  expect((await post("/admin/schemes/peace-studies/follow", { origin: "http://elsewhere.test" })).status).toBe(403);
  expect(follower.follow).not.toHaveBeenCalled();
  const res = await post("/admin/schemes/peace-studies/follow");
  expect([res.status, res.headers.get("location")]).toEqual([303, "/admin/schemes"]);
  expect(follower.follow).toHaveBeenCalledWith("peace-studies");
  expect((await post("/admin/schemes/peace-studies/unfollow")).status).toBe(303);
  expect(follower.unfollow).toHaveBeenCalledWith("peace-studies");
});

it("reloads while a scheme's concepts are on their way, and says when one fails", async () => {
  schemes[1] = { ...schemes[1], followed: true, status: { ...ok, phase: "pending" } };
  expect(await show()).toContain("location.reload");
  schemes[1] = { ...schemes[1], status: { ...ok, phase: "error", error: "no <answer>" } };
  const html = await show();
  expect(html).toContain("no &lt;answer&gt;");
  expect(html).not.toContain("location.reload");
});

it("says why a scheme wasn't followed", async () => {
  follower.follow = async () => { throw new ToolError("its slugs repeat"); };
  const res = await post("/admin/schemes/peace-studies/follow");
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("its slugs repeat");
});

it("says so when terminology-mcp can't be reached, or following is off", async () => {
  error = "terminology-mcp unreachable";
  schemes = [schemes[0]];
  expect(await show()).toContain("terminology-mcp unreachable");
  await close();
  await serve();
  expect(await show()).toContain("Following is off");
  expect((await post("/admin/schemes/peace-studies/follow")).status).toBe(503);
});

describe("tags that aren't concepts", () => {
  const TAGS = "/admin/worklists/unresolved_tags";
  const list = async (query = "") => (await fetch(`${base}${TAGS}${query}`)).text();
  const make = (fields: [string, string][], origin = base) => fetch(`${base}${TAGS}`, { method: "POST", headers: { origin }, body: new URLSearchParams(fields), redirect: "manual" });

  it("lists them with a box each and one button, without labels or a command to run", async () => {
    const html = await list();
    expect(html).toContain('name="tag" value="silence"');
    expect(html).toContain('value="a &lt;tag&gt;"');
    expect(html).toContain("Make concepts");
    for (const no of ["project:on-curiosity", "quote-mcp propose", "<select"]) expect(html).not.toContain(no);
    schemes[1] = { ...schemes[1], followed: true };
    expect(await list()).toContain('<option value="peace-studies">Peace &lt;Studies&gt;</option>');
  });

  it("makes the checked ones concepts, only from its own page", async () => {
    const fields: [string, string][] = [["scheme", "human-work"], ["tag", "silence"], ["tag", "a <tag>"]];
    expect((await make(fields, "http://elsewhere.test")).status).toBe(403);
    expect(follower.propose).not.toHaveBeenCalled();
    const res = await make(fields);
    expect([res.status, res.headers.get("location")]).toEqual([303, `${TAGS}?added=2`]);
    expect(follower.propose).toHaveBeenCalledWith(["silence", "a <tag>"], "human-work");
    expect(await list("?added=2")).toContain("2 concepts added");
    expect((await make([["scheme", "human-work"]])).headers.get("location")).toBe(TAGS);
  });

  it("says which weren't added, and why", async () => {
    follower.propose = async () => ({ proposed: ["silence"], failed: [{ tag: "a <tag>", reason: "a retired term uses it" }] });
    const res = await make([["scheme", "human-work"], ["tag", "silence"], ["tag", "a <tag>"]]);
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("1 concept added");
    expect(html).toContain("a &lt;tag&gt;: a retired term uses it");
    follower.propose = async () => { throw new ToolError("nowhere isn't a scheme followed here."); };
    expect((await make([["scheme", "nowhere"], ["tag", "silence"]])).status).toBe(400);
  });

  it("offers no button while following is off", async () => {
    await close();
    await serve();
    const html = await list();
    expect(html).toContain("silence");
    expect(html).not.toContain("Make concepts");
    expect((await make([["scheme", "human-work"], ["tag", "silence"]])).status).toBe(503);
  });
});
