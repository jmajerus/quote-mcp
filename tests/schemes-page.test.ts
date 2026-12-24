import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolError } from "../src/common.js";
import { serveHttp } from "../src/server.js";
import type { SchemeChoice, SchemeFollower } from "../src/terminology.js";
import { makeStore } from "./fixture.js";

/** /admin/schemes: what it shows, and what its buttons do. */

const ok = { phase: "ok" as const, through: 10, head: 10, blocked: null, error: null, at: null };
const choice = (id: string, rest: Partial<SchemeChoice> = {}): SchemeChoice => ({ id, label: id, description: "", terms: 3, unique: true, followed: false, configured: false, status: null, ...rest });
const access = { lanHosts: ["127.0.0.1"] };
let schemes: SchemeChoice[];
let error: string | null;
let follower: SchemeFollower;
let server: Server;
let base: string;

const serve = async (given?: SchemeFollower) => {
  server = await serveHttp(makeStore(), { host: "127.0.0.1", port: 0, access, schemes: given });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); });
const show = async () => (await fetch(`${base}/admin/schemes`)).text();
const post = (path: string, headers: Record<string, string> = { origin: base }) => fetch(`${base}${path}`, { method: "POST", headers, redirect: "manual" });

beforeEach(async () => {
  schemes = [choice("human-work", { followed: true, configured: true, status: ok }), choice("peace-studies", { label: "Peace <Studies>" }), choice("loose", { unique: false })];
  error = null;
  follower = { list: vi.fn(async () => ({ schemes, error })), follow: vi.fn(async () => {}), unfollow: vi.fn() };
  await serve(follower);
});
afterEach(close);

it("offers a button only for a scheme that can be followed or stopped", async () => {
  const html = await show();
  expect(html).toContain('action="/admin/schemes/peace-studies/follow"');
  expect(html).toContain("Peace &lt;Studies&gt;");
  expect(html).toContain("1 can’t be followed yet");
  for (const no of ["human-work/unfollow", "loose/follow", "location.reload"]) expect(html).not.toContain(no);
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
