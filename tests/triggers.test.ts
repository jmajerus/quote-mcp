import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DB } from "../src/db.js";
import type { ImportOutcome, Importer } from "../src/rebuild.js";
import { serveHttp } from "../src/server.js";
import { makeStore } from "./fixture.js";

/** What doesn't wait for the import timer: the public snapshot after a write, and an import asked for. */

let db: DB;
let server: Server;
let base: string;
let changed: ReturnType<typeof vi.fn>;
let outcome: ImportOutcome;
let status: ReturnType<Importer["status"]>;
let run: ReturnType<typeof vi.fn>;
const access = { lanHosts: ["127.0.0.1"] };

beforeEach(async () => {
  db = makeStore();
  changed = vi.fn();
  outcome = { ok: true, at: "2026-12-23T20:00:00.000Z", output: "Quotes: 1 added" };
  status = { running: false, last: null };
  run = vi.fn(async () => outcome);
  server = await serveHttp(db, { host: "127.0.0.1", port: 0, access, changed: changed as () => void, imports: { run: run as Importer["run"], status: () => status }, capture: { writer: () => db, corpus: null, primary: "users/1" } });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

const quote = () => db.prepare("SELECT id FROM quotes WHERE text LIKE 'Everyone deserves%'").pluck().get() as number;
const post = (path: string, form: Record<string, string> = {}, headers: Record<string, string> = { origin: base }) =>
  fetch(`${base}${path}`, { method: "POST", headers, body: new URLSearchParams(form), redirect: "manual" });

it("rebuilds the public snapshot after a write, and not after a request that wrote nothing", async () => {
  await fetch(`${base}/admin/quotes`);
  await post("/api/import");
  await post(`/admin/quotes/${quote()}/promote`, {}, {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(changed).not.toHaveBeenCalled();
  expect((await post(`/admin/quotes/${quote()}/promote`)).status).toBe(303);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
});

it("runs an import for POST /api/import and answers with how it went", async () => {
  const ok = await post("/api/import", {}, {});
  expect([ok.status, await ok.json()]).toEqual([200, outcome]);
  outcome = { ok: false, at: outcome.at, output: "no answer from Zotero" };
  const failed = await post("/api/import", {}, {});
  expect([failed.status, await failed.json()]).toEqual([500, outcome]);
  expect((await fetch(`${base}/api/import`)).status).toBe(405);
  expect(run).toHaveBeenCalledTimes(2);
});

it("runs one from the admin home's button, taken only from its own pages, and shows how it went", async () => {
  expect(await (await fetch(`${base}/admin`)).text()).toContain('action="/admin/import"');
  expect((await post("/admin/import", {}, { origin: "http://elsewhere.test" })).status).toBe(403);
  expect(run).not.toHaveBeenCalled();
  const res = await post("/admin/import");
  expect([res.status, res.headers.get("location")]).toEqual([303, "/admin"]);
  expect(run).toHaveBeenCalledTimes(1);
  status = { running: true, last: null };
  const during = await (await fetch(`${base}/admin`)).text();
  expect(during).toContain("Importing from Zotero");
  expect(during).not.toContain('action="/admin/import"');
  status = { running: false, last: { ...outcome, output: "Quotes: <1> added" } };
  const after = await (await fetch(`${base}/admin`)).text();
  expect(after).toContain("Imported on request at 2026-12-23 20:00 UTC");
  expect(after).toContain("Quotes: &lt;1&gt; added");
});
