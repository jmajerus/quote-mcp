import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type AddQuoteOptions, MAX_QUOTE, addQuote } from "./capture.js";
import type { DB } from "./db.js";
import { deleteQuote, proposeFix, updateQuote } from "./edits.js";
import { QUEUES, REFERS_BACK, ToolError, citeQuote, getConcept, getQuote, listConcepts, overview, searchQuotes, worklist } from "./queries.js";
import { type ConceptSet, listSets, setConcepts } from "./sets.js";
import type { ClientSeen } from "./provenance.js";

export const VERSION = "0.3.0";

const INSTRUCTIONS = `Search and cite a store of quotations from books, most of them paper books that exist only on the shelf, collected over years and tagged with concepts.
Concepts belong to named schemes; "human-work" (the human side of work) holds themes such as mobbing, false self, or psychic prison, with broader, narrower, related, and opposite concepts. A concept in another scheme goes by scheme:slug ("peace-studies:conflict"), and a tag written that way means that scheme's concept; a bare name means human-work's when both have it. Search by concept includes narrower concepts unless narrower=false. Concept sets name a part of a scheme (list_sets); search and list_concepts take set to stay within one.
Typical flow: search_quotes (words, a concept, an author, or a work) → get_quote for the full record → cite_quote for a CSL JSON item, a locator, and a Pandoc citation.
Beside quotes are notes: your own words at a page, or about a whole work, with no quoted text (kind "note"; the words are in note). Search finds both unless kind is given; cite_quote on a note gives the work and the place, not a quotation.
Words in a search are looked for in the quote's text and comment only, so a phrase search finds sources that use the phrase; to find quotes tagged with a concept, use concept (or tag).
A quote's status is "transcribed" (typed or OCR'd from the book, not checked against a text) or "unparsed" (not yet split from its note; left out of search by default). Flags such as ocr_suspect or no_locator say what to check before quoting. When a work has several editions in Zotero, cite_quote lists them under editions, each with its citekey; cite the one the page number belongs to.
To save a quote, use add_quote with a work key from holdings-mcp's find_work (or a citekey): when the work has a Calibre book, is a Zotero item whose PDF papers-mcp has indexed, or is a reading in readings-mcp (reading:<uuid>, a Zotero item filed from one, or a shelf book with chapter excerpts there), the words are checked against its text and saved as the book, paper, or reading has them (status "verified"); with no match nothing is saved and the closest passages come back. A paper book's quote is saved "transcribed". For a chapter of an edited volume, give its chapter_author when saving. A book filed in Zotero moments ago works too: a key the mirror lacks brings it up to date first. A quote's text, page, or chapter author change only by propose_quote_fix, which a person accepts; the one exception is add_quote's extends, which lengthens a verified quote an agent saved to the complete passage, checked against the book. In another portal, update_quote sets a saved quote's tags and comment, and delete_quote removes a quote an agent saved. corpus-mcp's quote tools are retired: its quotes are here now.`;

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(forAgents(value), null, 2) }] };
}

const isWorkSummary = (v: unknown): v is { id: number } & Record<string, unknown> =>
  typeof v === "object" && v !== null && typeof (v as { id?: unknown }).id === "number" && "title" in v && "match" in v;

/**
 * A result as agents get it: a quote's work is named by its key (work.key "quote:838"), never a bare number beside
 * the quote's own id, which agents took for the quote's (#47); search_quotes' works list gives the same keys. The
 * key is one every tool here and holdings-mcp take as a work. The admin pages keep the numbers.
 */
export function forAgents(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(forAgents);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    if (k === "work" && isWorkSummary(v)) {
      const { id, ...rest } = v;
      return [k, { key: `quote:${id}`, ...forAgents(rest) as object }];
    }
    if (k === "works" && Array.isArray(v) && v.every((id) => typeof id === "number")) return [k, v.map((id) => `quote:${id}`)];
    return [k, forAgents(v)];
  }));
}

/** Runs a tool body, turning ToolError into an isError result the agent can act on. */
function run(body: () => unknown): CallToolResult {
  try {
    return json(body());
  } catch (error) {
    if (error instanceof ToolError) return { isError: true, content: [{ type: "text", text: error.message }] };
    throw error;
  }
}

async function runAsync(body: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return json(await body());
  } catch (error) {
    if (error instanceof ToolError) return { isError: true, content: [{ type: "text", text: error.message }] };
    throw error;
  }
}

/** What add_quote needs: a writable connection to the store (the server's own is read-only), corpus-mcp, papers-mcp, and readings-mcp. */
export interface Capture extends Omit<AddQuoteOptions, "actor"> {
  writer: () => DB;
  /** Replaces the ISBN lookup, in tests. */
  lookupIsbn?: (isbn: string) => Promise<import("./isbn.js").PrintBook | null>;
  /** Replaces filing the accepted book in Zotero, in tests. */
  filePrintBook?: (book: import("./isbn.js").PrintBook, writeToken: string) => Promise<import("./isbn.js").FiledItem>;
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const quoteId = z.number().int().min(1).describe("Quote id from search_quotes");

/**
 * What the call presented about its client, for a quote's provenance stamp: the name and version from the
 * request's _meta (a stateless server sees no initialize), else from initialize on a stdio connection, and the
 * HTTP user agent. Observed, not attested; through the Authoring Portal it can be the portal's.
 */
function clientSeen(server: McpServer, extra: { _meta?: Record<string, unknown>; requestInfo?: { headers?: Record<string, string | string[] | undefined> } }): ClientSeen {
  const meta = extra._meta?.["io.modelcontextprotocol/clientInfo"] as { name?: unknown; version?: unknown } | undefined;
  const info = meta ?? server.server.getClientVersion();
  const ua = extra.requestInfo?.headers?.["user-agent"];
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined);
  return { name: text(info?.name), version: text(info?.version), user_agent: text(Array.isArray(ua) ? ua[0] : ua) };
}

/** `caller.by` is the signed-in person behind an HTTP request (or "lan"), for the provenance of quotes it saves. */
export function createServer(db: DB, sets: ConceptSet[] = [], capture?: Capture, caller: { by?: string | null } = {}): McpServer {
  const within = (set: string | undefined) => (set ? setConcepts(db, sets, set) : undefined);
  const server = new McpServer({ name: "quote-mcp", version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool("search_quotes", {
    title: "Search quotes",
    description: "Search the quote store. Combine any of: words (full text over the quote's text and comment, not its tags; words are ANDed, \"quoted phrases\" kept together, a trailing * matches a prefix), a concept, a tag, an author, a work. Results are ranked when there are words, with matches in «» in the snippet. Each result comes with its kind (quote or note), work, locator, tags, and flags; a note's words are in note. A result's id is the quote's; its work is named by work.key (quote:<id>), which any tool taking a work accepts, and works lists the keys of the works found.",
    inputSchema: {
      query: z.string().optional().describe("Words or \"quoted phrases\" to find"),
      concept: z.string().optional().describe('A concept by name or slug ("job loss", "psychic-prison"); see list_concepts'),
      narrower: z.boolean().optional().describe("Include quotes tagged with narrower concepts (default true)"),
      set: z.string().optional().describe("A concept set's slug: only quotes tagged with one of its concepts; see list_sets"),
      tag: z.string().optional().describe("An exact tag, including tags that aren't concepts"),
      author: z.string().optional().describe("Part of an author's name, a chapter author, or an attribution"),
      work: z.string().optional().describe("Any key holdings-mcp's find_work gives for a work (zotero:<library>/<key>, calibre:<uuid>, quote:<id>), a Calibre book id (main:42), a citekey, a Zotero item key, or part of a work's title"),
      flag: z.enum(["no_locator", "kindle_locator", "chapter_author", "unbalanced_quotes", "list_quote", "title_tag_only", "compound_tag", "commentary_mixed", "long", "ocr_suspect", "anchor_lost", "anchor_missing", "unverified_page", "page_disagrees", "unpaginated"]).optional(),
      status: z.enum(["transcribed", "verified", "unparsed", "any"]).optional().describe("Default: everything except unparsed"),
      kind: z.enum(["quote", "note", "any"]).optional().describe("Quotes, notes (your own words, no quoted text), or both (the default)"),
      limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
      offset: z.number().int().min(0).optional(),
    },
    annotations: readOnly,
  }, ({ set, ...args }) => run(() => searchQuotes(db, { ...args, within: within(set) })));

  server.registerTool("get_quote", {
    title: "Get a quote",
    description: "One quote or note in full: text (a note's words are in note and comment), locator, work, tags with their concepts, keyword-in-context marks, comment, suspect words, where it came from (the old site, Zotero notes), and its history.",
    inputSchema: { id: quoteId },
    annotations: readOnly,
  }, ({ id }) => run(() => getQuote(db, id)));

  server.registerTool("cite_quote", {
    title: "Cite a quote",
    description: "The quote with a CSL JSON item for its work, the locator, the Better BibTeX citekey, and a Pandoc citation such as [@roberts1993victory, p. 44] or, for an EPUB, [@russell2019human, chap. 1]. A work not in Zotero yet is cited from its Calibre book: by the citekey corpus-mcp has for it (pinned, or a Zotero match's), else the one corpus-mcp proposes, with a warning saying which; a work from the old site uses that site's record. A quote checked against a Calibre book keeps its stored text, including paragraph breaks, verse lines, lists, and indentation supplied by corpus-mcp's extractor, with book (the Calibre book, its book_id for corpus-mcp's cite_passage) and position: section (for citing an EPUB by chapter), page_label (the number printed on the page, the one to cite; null for an EPUB or MOBI), and file_page (the 1-based position in the book's file, as corpus-mcp's read_book shows it, where the passage starts; not citable). Warnings say what to check: no page, possible OCR errors, a work not yet in Zotero.",
    inputSchema: { id: quoteId },
    annotations: readOnly,
  }, ({ id }) => run(() => citeQuote(db, id)));

  server.registerTool("list_concepts", {
    title: "List concepts",
    description: "The concepts quotes are tagged with, by scheme, with definitions, alternative labels, and how many quotes each has. Filter by words in the label, alternative labels, or definition.",
    inputSchema: {
      query: z.string().optional().describe("Words to look for"),
      scheme: z.string().optional().describe('A scheme slug, e.g. "human-work"'),
      set: z.string().optional().describe("Only the concepts in this concept set; see list_sets"),
    },
    annotations: readOnly,
  }, ({ set, ...args }) => run(() => listConcepts(db, { ...args, within: within(set) })));

  server.registerTool("list_sets", {
    title: "List concept sets",
    description: "Named concept sets: parts of a scheme picked for a map or a theme (despair and its neighbours, say), with how many concepts and quotes each has. Pass a set's slug as set to search_quotes or list_concepts.",
    inputSchema: {},
    annotations: readOnly,
  }, () => run(() => listSets(db, sets)));

  server.registerTool("get_concept", {
    title: "Get a concept",
    description: "One concept: definition, alternative labels, WordNet link and synset (its words, definition, and broader synsets, from Open English WordNet), its broader, narrower, related, and opposite concepts, and how many quotes it has (with and without narrower concepts).",
    inputSchema: { concept: z.string().describe('Name, slug, or scheme:slug, e.g. "mobbing" or "human-work:false-self"') },
    annotations: readOnly,
  }, ({ concept }) => run(() => getConcept(db, concept)));

  server.registerTool("worklist", {
    title: "Quote worklist",
    description: "What needs a person: unparsed quotes to split, works whose Zotero edition is ambiguous or that aren't in Zotero yet, tags that aren't concepts, and quotes by flag (no_locator, ocr_suspect, anchor_lost: a verified quote its Calibre book's or paper's new file no longer has, …). Call with no queue for the counts. terminology-mcp holds the concepts: to make an unresolved tag one, call its propose_term with scheme \"human-work\", a label, and evidence {quote: <id>, tag}, and leave the quote's tags alone.",
    inputSchema: {
      // Not refers_back: a word list's guesses, for a person. An agent judges what it saves as it saves it.
      queue: z.enum(QUEUES).exclude([REFERS_BACK]).optional(),
      work: z.string().optional().describe("Limit a quote queue to one work: any key search_quotes takes as work, or part of its title"),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
    },
    annotations: readOnly,
  }, ({ queue, ...rest }) => run(() => {
    if (queue) return worklist(db, queue, rest);
    const { queues: { [REFERS_BACK]: _, ...queues }, ...counts } = overview(db);
    return { ...counts, queues };
  }));

  if (capture) {
    server.registerTool("add_quote", {
      title: "Add a quote",
      description: `Save a quote from a work. First read the page around it, and choose the shortest unbroken run the author would recognize as their own view if it were read alone: nothing in it that points outside it ("this threat", an opening "It"), no next sentence that limits or reverses it, and not a view the author goes on to reject. In comment, say what the passage does in the author's argument, and why it bears on what you're citing it for. When the work is a Zotero item whose PDF papers-mcp has indexed, papers-mcp checks the words against the PDF, and the answer carries item (the Zotero item) where it would carry book; when it's a reading in readings-mcp (a saved article or web page: reading:<uuid>, or the Zotero item it's filed as), readings-mcp checks them, and the answer carries reading in place of book; a shelf book with chapter excerpts in readings-mcp is checked against those first, then as any book is; otherwise, when the work has a Calibre book with text, corpus-mcp checks the words against it first: on a match the quote is saved with the book's exact wording and printed page, status "verified"; with no match nothing is saved and the error lists the closest passages, so quote again from those. A source with no printed pages (an EPUB, a PDF converted from one, one pinned unpaginated, a web page) is cited by its chapter or section instead ("chap. 7", "sec. 7.2", "sec. Introduction"); a reading with no headings, by its paragraph ("para. 4"); or by the work alone when it has neither. Two kinds of page number: file_page is the position in the book's file (corpus-mcp's read_book page), only where the check starts looking and never cited; page_label the number printed on the page, the one to cite. Leave page_label out unless you checked the printed number (with render_page): the source's own printed page is used when it has one. Once the words match the quote is always saved; when the pages given don't fit, the answer's warnings say what was used instead (the source's pinned page over yours; your page kept where the PDF's numbering isn't pinned, flagged unverified_page; your page not used for a source with no printed pages). A work with no Calibre book (a paper book) is saved "transcribed", with the page_label or locator you give. A retry with the same request_id, or the same words for the same work, returns the quote already saved. The answer carries book, the Calibre book it was checked against (null when it wasn't), and for a verified quote position: section, page_label, and file_page. Tags that aren't concepts are kept as written (see worklist unresolved_tags). To lengthen a saved quote to the complete passage it belongs to, pass its number as extends with the longer text: the text is checked as any is, the saved quote's words must be a run of it, and that quote then takes the longer text, place, and anchor, keeping its number, tags, and history (answer extended: its number); a draft citing it can quote its old words as a run. Only a verified quote an agent saved, that no person has edited or promoted, can be lengthened; for any other, nothing is saved and the error says so (not-extendable). A verified quote you save, or that an agent saved before, comes back with context, the sentences just before and after it: read the quote without them, and if it no longer says what the author says, lengthen it.`,
      inputSchema: {
        work: z.string().describe("The work: a key from holdings-mcp's find_work (zotero:<library>/<key> or quote:<id>), a citekey, a Zotero item key, or a Calibre book id (main:42)"),
        text: z.string().max(MAX_QUOTE).describe("The words quoted, as in the book"),
        page_label: z.string().max(100).optional().describe('The number printed on the page ("211" or "211-212"), the one to cite, when you checked it (render_page). For a book with text the source\'s own printed page is used when it has one; leave it out for an EPUB or MOBI'),
        file_page: z.number().int().min(1).optional().describe("The 1-based position in the book's file, as corpus-mcp's read_book shows it: where the check starts looking. Never cited; the quote is saved where the passage is found"),
        locator: z.string().max(200).optional().describe('For a work with no text to check against (a paper book): a place other than a printed page, "chap. 3", "sec. Introduction", "para. 4", or "Kindle loc. 208". For a verified quote the source\'s place is used'),
        page: z.string().optional().describe('Deprecated, kept for one release: use page_label (or file_page). The page as printed ("211" or "211-212"), not checked against the passage; for a book with text, its number is also where the check starts looking when file_page isn\'t given'),
        chapter_author: z.string().max(300).optional().describe('For a chapter of an edited volume, the chapter\'s author as "Family, Given" ("Dewandre, Nicole"); the work\'s own creators are the volume\'s editors. Set it here when saving: afterwards it changes only through propose_quote_fix'),
        comment: z.string().optional().describe("Your note on the quote"),
        tags: z.array(z.string()).optional().describe('Concepts (by label or slug) or other tags, e.g. ["mobbing", "project:on-curiosity"]'),
        request_id: z.string().max(200).optional().describe("Any id unique to this quote, so a retry doesn't save it twice"),
        extends: z.number().int().min(1).optional().describe("A saved quote this text lengthens (its words are a run of this text): that quote takes the longer text in place, keeping its number, instead of a second quote being saved"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, (args, extra) => runAsync(() => addQuote(capture.writer(), args, {
      corpus: capture.corpus, papers: capture.papers, readings: capture.readings, primary: capture.primary, refreshZotero: capture.refreshZotero, caller: { by: caller.by ?? null, client: clientSeen(server, extra) },
    })));

    server.registerTool("update_quote", {
      title: "Change a quote's tags or comment",
      description: "Add or remove tags, or set the comment (empty clears it), on a quote. Changes go into the quote's history. A removed tag stays off even if the quote's Zotero note still has it. The tag private keeps a record off the public site: it can be added here, but only a person takes it off. A note's words are a person's own and aren't changed here. To change a quote's text, page, or chapter author, use propose_quote_fix.",
      inputSchema: {
        id: quoteId,
        comment: z.string().max(4000).nullable().optional().describe("The new comment; empty or null clears it"),
        add_tags: z.array(z.string()).optional().describe("Concepts (by label or slug) or other tags to add"),
        remove_tags: z.array(z.string()).optional().describe("Tags to take off"),
        reason: z.string().max(500).optional().describe("Why, for the history"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, (args) => run(() => updateQuote(capture.writer(), args, "agent")));

    server.registerTool("propose_quote_fix", {
      title: "Propose a fix to a quote",
      description: "Propose a change to a quote's text, page or location, or chapter author, for a person to accept or reject; nothing changes until they do. Say why, and give evidence (where you checked) when there is some. A quote checked against its book or paper (status verified) keeps the book's words: a proposal may add only a bracketed clarification (\"It [the threat] involves…\"); to lengthen one an agent saved to the complete passage, use add_quote with extends; to quote another passage, use add_quote. Pending proposals show in get_quote and worklist proposals.",
      inputSchema: {
        id: quoteId,
        text: z.string().max(MAX_QUOTE).optional().describe("The corrected words"),
        page_label: z.string().max(100).optional().describe('The number printed on the page ("211", "211-212"), the one to cite; sets the locator to that page. Not a file_page (the position in the book\'s file, which read_book shows). Give this or locator'),
        locator: z.string().max(100).nullable().optional().describe('The page as printed ("211", "211-212"; or pass page_label), "Kindle loc. 208", or an EPUB\'s chapter ("chap. 7.2"); empty or null for none'),
        chapter_author: z.string().max(200).nullable().optional().describe("Who wrote the chapter, in an edited volume; empty or null for none"),
        rationale: z.string().min(1).max(1000).describe("Why the change is right"),
        evidence: z.string().max(1000).optional().describe("Where you checked: a book and page, a URL"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, (args) => run(() => proposeFix(capture.writer(), args, "agent")));

    server.registerTool("delete_quote", {
      title: "Delete a quote",
      description: "Delete a quote that an agent saved (add_quote) or that came from corpus-mcp, and drop its anchor there. A quote imported from a Zotero note or the old site can't be deleted here, since the next import would bring it back. The quote as it was stays in its history.",
      inputSchema: { id: quoteId, reason: z.string().min(1).max(500).describe("Why it's deleted, for the history") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, ({ id, reason }) => runAsync(() => deleteQuote(capture.writer(), capture.corpus, id, reason, "agent", capture.papers ?? null, capture.readings ?? null)));
  }

  return server;
}
