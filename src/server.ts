import { ADJUST_PATH, type Reader, handleAdjust, handleCorpusQuotes, handlePublicStatus } from "./corpus-api.js";
import { handleHoldingsCounts } from "./holdings.js";
import type { Capture } from "./mcp.js";
import { AccessError, authorizeRequest, requestAccessConfig, type RequestAccessConfig } from './http-access.js';
import type { JWTVerifyGetKey } from 'jose';
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { handleApi, handleLinking, handlePublishedApi } from "./api.js";
import { LINKING, PUBLIC_API } from "./api-routes.js";
import type { DB } from "./db.js";
import { faviconBytes } from "./favicon.js";
import { serveMap } from "./map.js";
import type { DrainStatus } from "./drain.js";
import type { Published } from "./published.js";
import type { SiteView } from "./published-sqlite.js";
import type { SchemeFollower, TermSyncStatus } from "./terminology.js";
import { type ConceptSet, currentSets } from "./sets.js";
import { isSitePath, renderSite, withPreviewBanner } from "./site.js";
import { VERSION, createServer } from "./mcp.js";
import { ToolError, overview } from "./queries.js";
import { MAX_AUDIO, MAX_IMAGE, TranscribeError, captureKind, readCapture, transcribeAudio } from "./dictate.js";
import { currentWork, waitingForQuotes } from "./holdings-worklist.js";
import { type RefreshResult, workRefresher } from "./refresh.js";
import type { Importer } from "./rebuild.js";
import { adminRedirect, privateHome, renderAdmin, renderCaptureIsbn, renderSchemes, saveAcceptedWord, saveAdminEdit, saveCaptureForm, savePromotion, saveReview, saveReadsAlone, saveTagsAsConcepts } from "./web.js";

/**
 * Streamable HTTP at /mcp (stateless: a fresh server per request, JSON responses), the admin pages at
 * /admin, a read-only JSON API at /api (src/api.ts), the concept map's static files at /map/ when
 * QUOTE_MAP_DIR is set (src/map.ts), and /health. / says this is the private server and links to the rest: the public site is never shown here. Proxied/public-host requests now require a verified Access JWT
 * for the MCP or admin audience; direct LAN access and the separate public snapshot listener remain available.
 *
 * servePublic is a second listener, off unless QUOTE_PUBLIC_PORT is set: the LAN's preview of what the Worker
 * shows (src/site.ts), or the site itself, behind a hostname of its own, for those who don't publish to a Worker. It serves the public snapshot and the map and nothing else: no store, so it can show only what
 * was published.
 */

export interface ServeOptions {
  access?: RequestAccessConfig;
  accessKeys?: JWTVerifyGetKey;
  host: string;
  port: number;
  /** The concept map's built files, served at /map/; without it /map/ is 404. */
  mapDir?: string;
  /** The concept sets (src/sets.ts), for the API and the MCP tools. */
  sets?: ConceptSet[];
  /** The public snapshot, reread when it's rebuilt; without it (QUOTE_PUBLIC=none) there's no preview. */
  snapshot?: () => Promise<Published | null>;
  /** What the snapshot shows, for the admin pages' public labels (src/published-sqlite.ts snapshotSite). */
  site?: () => SiteView | null;
  /** The drain that keeps the snapshot's replica in D1 in step (src/drain.ts), for /health. */
  replica?: () => DrainStatus;
  /** holdings-mcp, whose worklist items waiting for quote-mcp the admin pages show (src/holdings-worklist.ts); without it, none are. */
  holdings?: { baseUrl: string };
  /** The subscriber that follows terminology-mcp's schemes (src/terminology.ts), for /health. */
  terms?: () => TermSyncStatus;
  /** Lists, adds, and drops the schemes it follows, for /admin/schemes, and makes tags concepts, for their worklist; absent while following is off. */
  schemes?: SchemeFollower;
  /** add_quote's writer and corpus-mcp; without it the MCP server is read-only. */
  capture?: Capture;
  /** Called after a request that wrote to the store through `capture`'s writer: a quote saved, edited, or promoted, say. */
  changed?: () => void;
  /** Runs the import on request (src/rebuild.ts importer), for POST /api/import and the Import now button; without it, only the timer does. */
  imports?: Importer;
  /** The same server on HTTPS, so a browser can use a microphone. Absent, only HTTP is served. */
  tls?: { cert: Buffer; key: Buffer; port: number };
  /** The preview's port, when it's on, and the public site's address, for the links at /. */
  previewPort?: number;
  publicUrl?: string;
}


/** What tools/deploy.mjs last installed (branch, commit, when), written beside the store after the restart, so read per request. */
function readDeployed(): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(process.env.QUOTE_DB ?? "data/quotes.db"), "deployed.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Answers /favicon.png (and /favicon.ico, which some browsers ask for), or false for any other path. */
function favicon(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
  if (url.pathname !== "/favicon.png" && url.pathname !== "/favicon.ico") return false;
  const body = faviconBytes();
  res.writeHead(200, { "content-type": "image/png", "content-length": body.length, "cache-control": "public, max-age=86400" }).end(req.method === "HEAD" ? undefined : body);
  return true;
}

const NO_SNAPSHOT = "There's no public snapshot yet. Build one with `quote-mcp publish --dry-run`; an import also builds it.";

/** Answers /site.json or the key list from the snapshot, or false when the path isn't one or nothing is public. */
async function linkingDoc(options: ServeOptions, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (!options.snapshot || !LINKING.test(url.pathname)) return false;
  const published = await options.snapshot();
  if (published) await handleLinking(published, req, res, url);
  else res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: NO_SNAPSHOT }));
  return true;
}

/** Answers a site page from the snapshot, or false when the path isn't one. */
async function sitePage(options: ServeOptions, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (!options.snapshot || !isSitePath(url.pathname)) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end();
    return true;
  }
  const published = await options.snapshot();
  if (!published) {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end(NO_SNAPSHOT);
    return true;
  }
  let html: string | null;
  try {
    html = await renderSite(published, url.pathname, url.searchParams);
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    html = null;
  }
  // With a replica in D1 the Worker is the public site, so this is only a preview of it.
  if (html !== null && options.replica && options.replica().phase !== "off") html = withPreviewBanner(html);
  if (html === null) res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  else res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" }).end(req.method === "HEAD" ? undefined : html);
  return true;
}

function listen(server: http.Server, port: number, host: string, what: string): Promise<http.Server> {
  return new Promise((resolve) => server.listen(port, host, () => {
    const a = server.address();
    console.error(`quote-mcp ${VERSION} listening on ${typeof a === "object" && a ? `${a.address}:${a.port}` : port} (${what})`);
    resolve(server);
  }));
}

/** A form or recording posted from the admin pages, taken only from a page this server served. */
function postedFromHere(req: http.IncomingMessage): boolean {
  const from = req.headers.origin ?? req.headers.referer;
  try {
    return Boolean(from) && new URL(from!).host === req.headers.host;
  } catch {
    return false;
  }
}

/** The body, or null when it is larger than the limit. The rest is discarded so the 413 can still be sent. */
async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) {
        req.resume();
        return null;
      }
      chunks.push(chunk as Buffer);
    }
  } catch (error) {
    if (size > limit) return null;
    throw error;
  }
  return Buffer.concat(chunks);
}

function sendHtml(res: http.ServerResponse, answer: { redirect: string } | { status: number; html: string } | null): void {
  if (!answer) res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  else if ("redirect" in answer) res.writeHead(303, { location: answer.redirect }).end();
  else res.writeHead(answer.status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(answer.html);
}

/** A recording or a scanned page from the capture editor, read and returned as JSON. */
async function readPost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const type = String(req.headers["content-type"] ?? "");
  const kind = captureKind(type);
  if (!kind) {
    res.writeHead(415, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Send a recording or a page image." }));
    return;
  }
  const body = await readBody(req, kind === "page" ? MAX_IMAGE : MAX_AUDIO);
  if (!body) {
    const error = kind === "page" ? "That page image is too large. Photograph one page." : "That recording is too long. Speak one quote, then stop.";
    res.writeHead(413, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error }));
    return;
  }
  try {
    const read = await readCapture(body, type);
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(read));
  } catch (error) {
    if (!(error instanceof TranscribeError)) throw error;
    res.writeHead(422, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify({ error: error.message }));
  }
}

/** A recording from the capture page, transcribed and returned as JSON. */
async function transcribePost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const type = String(req.headers["content-type"] ?? "");
  if (!type.startsWith("audio/") && type !== "application/octet-stream") {
    res.writeHead(415, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Send the recording as audio." }));
    return;
  }
  const body = await readBody(req, MAX_AUDIO);
  if (!body) {
    res.writeHead(413, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "That recording is too long. Speak one quote, then stop." }));
    return;
  }
  try {
    const text = await transcribeAudio(body, type);
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify({ text }));
  } catch (error) {
    if (!(error instanceof TranscribeError)) throw error;
    res.writeHead(422, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify({ error: error.message }));
  }
}

/**
 * A form posted from the admin pages: the edit form, or the capture form and its recording. It's taken only from a
 * page this server served (Origin, or failing that Referer, naming this host), so another site can't post it with
 * the person's Access session. Writes go through the writable connection; the redirect's GET then reads them
 * through the read-only one.
 */
async function adminPost(req: http.IncomingMessage, res: http.ServerResponse, path: string, capture: Capture | undefined, editor: string, sets: ConceptSet[] = []): Promise<void> {
  if (!postedFromHere(req)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forms are taken only from this server's own pages.");
    return;
  }
  if (!capture) {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end("Editing isn't set up on this server.");
    return;
  }
  if (path === "/admin/capture/transcribe") {
    await transcribePost(req, res);
    return;
  }
  if (path === "/admin/capture/read") {
    await readPost(req, res);
    return;
  }
  const body = await readBody(req, 64 * 1024);
  if (!body) {
    res.writeHead(413, { "content-type": "text/plain; charset=utf-8" }).end("The form is too large.");
    return;
  }
  const form = new URLSearchParams(body.toString("utf8"));
  if (path === "/admin/capture") {
    sendHtml(res, await saveCaptureForm(capture.writer(), form, editor, { corpus: capture.corpus, primary: capture.primary, refreshZotero: capture.refreshZotero, filePrintBook: capture.filePrintBook, sets }));
    return;
  }
  sendHtml(res, saveAcceptedWord(capture.writer(), path, form, editor) ?? saveReadsAlone(capture.writer(), path, editor) ?? savePromotion(capture.writer(), path, form, editor) ?? saveReview(capture.writer(), path, form, editor) ?? saveAdminEdit(capture.writer(), path, form, editor, sets));
}

/** holdings-mcp's address for a browser: this request's host with quote-mcp's name changed to holdings-mcp's, else the LAN base. */
function holdingsFor(req: http.IncomingMessage, lan: string): string {
  const host = String(req.headers.host ?? "");
  if (!/^quote-mcp(?:[.:]|$)/.test(host)) return lan;
  const scheme = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "http";
  return `${scheme}://${host.replace(/^quote-mcp/, "holdings-mcp")}`;
}

/** POST /api/refresh: picks up works filed in Zotero since the last import (src/refresh.ts), and says what moved. */
async function refreshNow(refresh: (() => Promise<RefreshResult>) | undefined, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const json = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST to refresh." }));
  if (!refresh) return void res.writeHead(503, json).end(JSON.stringify({ error: "This server doesn't refresh." }));
  const result = await refresh();
  for (const f of result.folded) console.error(`refresh: work ${f.work} (${f.title}): ${f.quotes} quote${f.quotes === 1 ? "" : "s"} moved to work ${f.into}.`);
  for (const e of result.errors) console.error(`refresh: ${e}`);
  res.writeHead(200, json).end(JSON.stringify(result));
}

/** POST /api/import: runs the import now and answers when it's done, with what it said; 500 when it failed. */
async function importNow(imports: Importer | undefined, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const json = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST to import." }));
  if (!imports) return void res.writeHead(503, json).end(JSON.stringify({ error: "This server doesn't import." }));
  const outcome = await imports.run();
  res.writeHead(outcome.ok ? 200 : 500, json).end(JSON.stringify(outcome));
}

/**
 * Says when a request has written to the store, by the writer connection's own count of rows it has changed, so no
 * kind of write has to be named here, and none can be missed.
 */
function writeWatch({ capture, changed }: ServeOptions): () => void {
  if (!capture || !changed) return () => {};
  const rows = () => capture.writer().prepare("SELECT total_changes()").pluck().get() as number;
  let seen = rows();
  return () => {
    const n = rows();
    if (n === seen) return;
    seen = n;
    changed();
  };
}

export function serveHttp(db: DB, options: ServeOptions): Promise<http.Server> {
  const wrote = writeWatch(options);
  const refresh = options.capture ? workRefresher(options.capture) : undefined;
  const access = options.access ?? requestAccessConfig(process.env, ["quote-mcp", "quote-mcp.localdomain"]);
  const onRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST") res.once("close", wrote);
    try {
      const auth = await authorizeRequest(req, url.pathname, access, options.accessKeys);
      const via = auth.via;
      if (url.pathname === "/health") {
        const { quotes, notes } = overview(db);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, version: VERSION, quotes, notes, deployed: readDeployed(), ...(options.replica ? { replica: options.replica() } : {}), ...(options.terms ? { terms: options.terms() } : {}) }));
        return;
      }
      if (favicon(req, res, url)) return;
      if (url.pathname === "/") {
        // The preview is plain HTTP on the LAN, so it's no use to a browser that came through Access.
        const host = new URL(`http://${req.headers.host}`).hostname;
        const preview = via === "lan" && options.previewPort ? `http://${host}:${options.previewPort}/` : undefined;
        const html = privateHome({ maps: !!options.mapDir, preview, publicUrl: options.publicUrl });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(req.method === "HEAD" ? undefined : html);
        return;
      }
      if (url.pathname === "/api/holdings/counts") {
        // A feed for holdings-mcp on the LAN, not for a browser behind Access.
        if (via !== "lan") res.writeHead(404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Not found." }));
        else handleHoldingsCounts(db, req, res, process.env.QUOTE_ZOTERO_LIBRARY || undefined);
        return;
      }
      if (url.pathname === "/api/refresh") {
        // For a service on the LAN that just filed something, not for a browser behind Access.
        if (via !== "lan") res.writeHead(404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Not found." }));
        else await refreshNow(refresh, req, res);
        return;
      }
      if (url.pathname === "/api/import") {
        // As /api/refresh, for a service on the LAN; a person uses the button on the admin home.
        if (via !== "lan") res.writeHead(404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Not found." }));
        else await importNow(options.imports, req, res);
        return;
      }
      const readerQuotes = /^\/api\/(corpus|papers|readings)\/quotes$/.exec(url.pathname);
      if (readerQuotes || url.pathname === "/api/papers/public" || url.pathname === "/api/readings/public") {
        // For corpus-mcp's, papers-mcp's, and readings-mcp's readers and admin pages on the LAN, not for a browser behind Access.
        if (via !== "lan") res.writeHead(404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Not found." }));
        else if (!readerQuotes) await handlePublicStatus(db, options.snapshot, req, res, url);
        else await handleCorpusQuotes(db, options.capture, req, res, url, readerQuotes[1] as Reader, options.snapshot);
        return;
      }
      const adjusting = ADJUST_PATH.exec(url.pathname);
      if (adjusting) {
        if (via !== "lan") res.writeHead(404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "Not found." }));
        else await handleAdjust(options.capture, req, res, adjusting[1] as Reader, Number(adjusting[2]));
        return;
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        await handleApi(db, req, res, url, options.sets);
        return;
      }
      if (url.pathname === "/map" || url.pathname.startsWith("/map/")) {
        await serveMap(options.mapDir, req, res, url);
        return;
      }
      if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
        if (req.method === "POST" && (url.pathname === "/admin/capture" || url.pathname === "/admin/capture/transcribe" || url.pathname === "/admin/capture/read" || /^\/admin\/(?:quotes\/\d+\/(?:edit|words|promote|reads-alone)|proposals\/\d+)$/.test(url.pathname))) {
          await adminPost(req, res, url.pathname, options.capture, auth.via === "access" ? (auth.email ?? auth.subject ?? "access") : "lan", options.sets);
          return;
        }
        if (req.method === "POST" && url.pathname === "/admin/import") {
          if (!postedFromHere(req)) res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forms are taken only from this server's own pages.");
          else if (!options.imports) res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end("Importing isn't set up on this server.");
          else {
            // It can outlast a request through Access, so the admin home follows it.
            void options.imports.run();
            res.writeHead(303, { location: "/admin" }).end();
          }
          return;
        }
        const schemePost = req.method === "POST" ? /^\/admin\/schemes\/([a-z0-9-]+)\/(follow|unfollow)$/.exec(url.pathname) : null;
        if (schemePost) {
          if (!postedFromHere(req)) res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forms are taken only from this server's own pages.");
          else if (!options.schemes) sendHtml(res, { status: 503, html: await renderSchemes(undefined) });
          else {
            try {
              await options.schemes[schemePost[2] as "follow" | "unfollow"](schemePost[1]);
              sendHtml(res, { redirect: "/admin/schemes" });
            } catch (error) {
              if (!(error instanceof ToolError)) throw error;
              sendHtml(res, { status: 409, html: await renderSchemes(options.schemes, error.message) });
            }
          }
          return;
        }
        if (req.method === "POST" && url.pathname === "/admin/worklists/unresolved_tags") {
          if (!postedFromHere(req)) {
            res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forms are taken only from this server's own pages.");
            return;
          }
          const body = await readBody(req, 256 * 1024);
          if (!body) res.writeHead(413, { "content-type": "text/plain; charset=utf-8" }).end("The form is too large.");
          else sendHtml(res, await saveTagsAsConcepts(db, options.schemes, new URLSearchParams(body.toString("utf8"))));
          return;
        }
        if (req.method !== "GET") {
          res.writeHead(405, { allow: "GET" }).end();
          return;
        }
        if (url.pathname === "/admin/schemes") {
          sendHtml(res, { status: 200, html: await renderSchemes(options.schemes) });
          return;
        }
        if (url.pathname === "/admin/capture" && url.searchParams.has("isbn")) {
          const answer = await renderCaptureIsbn(db, url.searchParams.get("isbn") ?? "", options.capture?.lookupIsbn);
          if ("redirect" in answer) res.writeHead(303, { location: answer.redirect }).end();
          else res.writeHead(answer.status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(answer.html);
          return;
        }
        const jump = adminRedirect(db, url.pathname, url.searchParams);
        if (jump) {
          res.writeHead(303, { location: jump }).end();
          return;
        }
        if (url.pathname === "/admin/holdings-worklist") {
          // Items are dismissed on holdings-mcp's worklist: on this request's host with holdings-mcp's name, else its LAN address.
          const base = options.holdings ? holdingsFor(req, options.holdings.baseUrl) : null;
          if (!base) res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("holdings-mcp isn't set up here (HOLDINGS_BASE).");
          else res.writeHead(302, { location: `${base}/worklist?owner=quote-mcp` }).end();
          return;
        }
        if (url.pathname === "/admin/waiting") {
          // The same items as JSON; ?work=<id> keeps that work's.
          const waiting = options.holdings ? await waitingForQuotes(db, options.holdings.baseUrl) : { items: [], off: true };
          const work = currentWork(db, url.searchParams.get("work") ?? "")?.id ?? -1;
          const body = url.searchParams.has("work") ? { ...waiting, items: waiting.items.filter((i) => i.work?.id === work) } : waiting;
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
          return;
        }
        // The home and a work's quotes show what holdings-mcp has waiting for quote-mcp.
        const waits = options.holdings && (url.pathname === "/admin" || url.pathname === "/admin/" || (url.pathname === "/admin/quotes" && url.searchParams.get("work")));
        const waiting = waits ? await waitingForQuotes(db, options.holdings!.baseUrl) : null;
        let html: string | null;
        try {
          html = renderAdmin(db, url.pathname, url.searchParams, options.sets, waiting, options.site?.(), options.imports?.status(), options.schemes);
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end(error.message);
          return;
        }
        if (html === null) res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
        else res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
        return;
      }
      if (url.pathname !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      if (req.method !== "POST") {
        // Stateless: no server-initiated stream (GET) and no sessions to end (DELETE).
        res.writeHead(405, { allow: "POST, OPTIONS", "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null,
        }));
        return;
      }
      const mcp = createServer(db, options.sets, options.capture, { by: via === "access" ? (auth.email ?? auth.subject ?? "access") : "lan" });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (error instanceof AccessError) {
        if (!res.headersSent) res.writeHead(error.status, {"content-type":"application/json", "cache-control":"no-store"}).end(JSON.stringify({error:error.message}));
        return;
      }
      console.error(error);
      if (!res.headersSent) res.writeHead(500).end();
    }
  };
  const server = http.createServer(onRequest);
  const secure = options.tls ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, onRequest) : undefined;
  if (secure) {
    (server as http.Server & { secure?: https.Server }).secure = secure;
    server.on("close", () => { secure.close(); });
  }
  const setCount = currentSets(db, options.sets).length;
  const sets = setCount ? ` with ${setCount} concept set${setCount === 1 ? "" : "s"}` : "";
  const what = `/mcp, /admin, /api${sets}${options.mapDir ? `, /map/ from ${options.mapDir}` : ""}`;
  const started = listen(server, options.port, options.host, what);
  if (secure && options.tls) return listen(secure, options.tls.port, options.host, `https ${what}`).then(() => started);
  return started;
}

/** The preview listener: the public site and the map's API from the snapshot, and the map; 404 for everything else. */
export function servePublic(options: ServeOptions): Promise<http.Server> {
  const { snapshot } = options;
  if (!snapshot) throw new Error("A preview of the public site needs QUOTE_PUBLIC (catalogue or quotes).");
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (favicon(req, res, url)) return;
      if (await sitePage(options, req, res, url)) return;
      if (await linkingDoc(options, req, res, url)) return;
      if (PUBLIC_API.test(url.pathname)) {
        const published = await snapshot();
        if (published) await handlePublishedApi(published, req, res, url);
        else res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: NO_SNAPSHOT }));
        return;
      }
      if (url.pathname === "/map" || url.pathname.startsWith("/map/")) {
        await serveMap(options.mapDir, req, res, url);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  return listen(server, options.port, options.host, `the public site's preview, from the snapshot: /${options.mapDir ? ", /map/" : ""}, /api/graph, /api/concepts, /api/sets, /site.json`);
}

export async function serveStdio(db: DB, sets: ConceptSet[] = [], capture?: Capture): Promise<void> {
  await createServer(db, sets, capture).connect(new StdioServerTransport());
}
