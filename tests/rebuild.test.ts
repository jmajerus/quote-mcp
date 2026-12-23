import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { readIntro } from "../src/intro.js";
import { snapshotRebuilder } from "../src/rebuild.js";
import { buildSnapshot } from "../src/snapshot.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-rebuild-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Arguments that run a script standing in for the build. */
const script = (body: string) => ["-e", `const fs = require("node:fs"); ${body}`];
const runs = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").length : 0);

it("runs one build at a time, and one more for all that were asked for meanwhile", async () => {
  const started = path.join(dir, "started");
  const gate = path.join(dir, "gate");
  const lines: string[] = [];
  const rebuild = snapshotRebuilder(process.execPath, script(`fs.appendFileSync(${JSON.stringify(started)}, "x");
    const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(t); console.log("built"); } }, 10);`), (l) => lines.push(l));
  rebuild();
  expect(lines).toEqual([]);
  await vi.waitFor(() => expect(runs(started)).toBe(1), 5000);
  rebuild();
  rebuild();
  rebuild();
  expect(runs(started)).toBe(1);
  fs.writeFileSync(gate, "");
  await vi.waitFor(() => expect(lines).toEqual(["built", "built"]), 5000);
  expect(runs(started)).toBe(2);
});

it("logs a build that fails or hangs, and builds again when asked", async () => {
  const lines: string[] = [];
  const failing = snapshotRebuilder(process.execPath, script(`console.error("no store"); process.exit(1);`), (l) => lines.push(l));
  failing();
  await vi.waitFor(() => expect(lines).toEqual(["Public snapshot not rebuilt: no store"]), 5000);
  failing();
  await vi.waitFor(() => expect(lines).toHaveLength(2), 5000);
  const hung = snapshotRebuilder(process.execPath, script("setInterval(() => {}, 1000);"), (l) => lines.push(l), 200);
  hung();
  await vi.waitFor(() => expect(lines[2]).toBe("Public snapshot not rebuilt: stopped after 0.2 seconds"), 5000);
});

it("builds the snapshot with the command the server gives it", async () => {
  const store = path.join(dir, "quotes.db");
  const snapshot = path.join(dir, "public.db");
  openDb(store).close();
  const lines: string[] = [];
  vi.stubEnv("QUOTE_DB", store);
  vi.stubEnv("QUOTE_SNAPSHOT", snapshot);
  vi.stubEnv("QUOTE_PUBLIC", "quotes");
  try {
    snapshotRebuilder(process.execPath, ["--import", "tsx", path.resolve("src/cli.ts"), "publish", "--dry-run", "--if-public"], (l) => lines.push(l))();
    await vi.waitFor(() => expect(lines).toHaveLength(1), 15_000);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(lines[0]).toMatch(/^Public snapshot \(quotes\): 0 records/);
  const snap = new Database(snapshot, { readonly: true });
  expect(snap.prepare("SELECT value FROM meta WHERE key = 'level'").pluck().get()).toBe("quotes");
  snap.close();
}, 20_000);

it("waits for another process's build, then reads the store as it is by then", async () => {
  const store = path.join(dir, "turns.db");
  const snapshot = path.join(dir, "turns-public.db");
  const db = openDb(store);
  const other = new Database(`${snapshot}.lock`);
  other.exec("BEGIN IMMEDIATE");
  const lines: string[] = [];
  vi.stubEnv("QUOTE_DB", store);
  vi.stubEnv("QUOTE_SNAPSHOT", snapshot);
  vi.stubEnv("QUOTE_PUBLIC", "quotes");
  try {
    snapshotRebuilder(process.execPath, ["--import", "tsx", path.resolve("src/cli.ts"), "publish", "--dry-run", "--if-public"], (l) => lines.push(l))();
  } finally {
    vi.unstubAllEnvs();
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(lines).toEqual([]);
  expect(fs.existsSync(snapshot)).toBe(false);
  db.prepare("INSERT INTO schemes (slug, label, created_at) VALUES ('late', 'Added while it waited', '2026-12-23')").run();
  db.close();
  other.close();
  await vi.waitFor(() => expect(lines).toHaveLength(1), 15_000);
  const snap = new Database(snapshot, { readonly: true });
  expect(snap.prepare("SELECT label FROM schemes WHERE slug = 'late'").pluck().get()).toBe("Added while it waited");
  snap.close();
}, 20_000);

it("clears what a killed build left behind, and nothing else", () => {
  const folder = fs.mkdtempSync(path.join(dir, "dead-"));
  const file = path.join(folder, "public.db");
  for (const name of ["public.db.99999.tmp", "public.db.99999.tmp-journal", "public.db.old.tmp", "quotes.db.99999.tmp"]) fs.writeFileSync(path.join(folder, name), "");
  const db = openDb(":memory:");
  buildSnapshot(db, { level: "quotes", notes: false, intro: readIntro("# Quotes"), collections: {}, sets: [], maps: [] }, file);
  db.close();
  expect(fs.readdirSync(folder).sort()).toEqual(["public.db", "public.db.lock", "public.db.old.tmp", "quotes.db.99999.tmp"]);
});
