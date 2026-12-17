# Quotes from readings (readings-mcp)

**Status: agreed with readings-mcp on 2026-12-17 (its PLAN.md, stage 5, as the Stage 5 handoff
amended it). readings-mcp built its side in its PR #5. quote-mcp's side is `src/readings.ts`, with
the routing in `src/capture.ts` and the Reader routes in `src/corpus-api.ts`.**

readings-mcp keeps saved web pages and articles, Markdown, DOCX, EPUB, uploaded PDFs, and Paperless
scans of chapters of shelf books. It answers the same API as papers-mcp, keyed by reading
(`reading:<uuid>`). So quote-mcp checks a reading's words, and keeps and follows its anchors, the same
way it does for a paper or a book.

## How a reading stands to Zotero

- **Unfiled.** No Zotero item yet. Its quotes go on a work of its own, keyed by the reading's UUID
  (`work_origins` kind `reading`).
- **Filed** (relation `same`). The reading *is* a Zotero item. Its quotes go on that item's work.
- **An excerpt** (relation `excerpt_of`, `coverage: "excerpt"`, `excerpt_range`). The reading is a
  chapter scanned from a shelf book. Its quotes go on the book's work. One book can have several
  excerpts.

When an unfiled reading is filed, or found to be an excerpt, its work is folded into the Zotero item's
work, as a Calibre book's is. Its quotes move with it, and `quote:<old id>` keeps resolving. This
happens at save time when readings-mcp's answer says so, and at each import from the items feed
(`followReadingMatches`).

## Which service checks a quote

`add_quote` sends a work to readings-mcp when the copy of its items feed has it:

- a `reading:<uuid>` work (or a bare UUID readings-mcp lists, or a citekey only readings-mcp has);
- a Zotero item that a reading is filed as (`same`);
- a shelf book that has excerpts (`excerpt_of`). readings-mcp is asked with the book's key and
  searches each excerpt. When it answers no-match or no-text, the book goes on to its own handling:
  corpus-mcp, or a typed quote. The answer's warnings say so. That keeps shelf quotes from other
  chapters working.

A Zotero item that is both a paper and a reading goes to papers-mcp first. holdings-mcp's overlap
check flags such items.

The items feed is `GET /api/readings/items` (strong ETag). Each import copies it into `reading_items`
(schema 13), so choosing a service makes no request.

## readings-mcp's API

Base URL: `READINGS_BASE`, by default `http://readings-mcp.localdomain:8000`; `off` disables it. Every
route is LAN only. The details are in readings-mcp's `src/anchors.ts`.

- **`POST /api/verify { reading, text, file_page? }`**: `item` and `book` are aliases for `reading`.
  - The answer is papers-mcp's, with `reading` (a ReadingRef) in place of `item`, and with `paragraph`
    and `end_paragraph`.
  - `locator` is printed-page text or null. It's null whenever `label_source` is `file` or
    `unpaginated`.
  - Errors: `no-reading` (passed on as corpus-mcp's `no-book`), `no-text` (with `reading`), and
    `ambiguous`, which lists `readings` (passed on as `books`).
- **Anchors** are papers-mcp's fields, with `reading_uuid` in place of `zotero` and `attachment`, and
  `paragraph` and `end_paragraph`, null for PDFs and headings. They have no `zotero` field.
- **`POST /api/anchors`, `DELETE /api/anchors/<quote_id>`, `GET /api/anchors/changes?since=N`**
  work as papers-mcp's do. readings-mcp re-anchors on every refresh and every `pin_page_labels`.
- **Reader pages**: `GET /admin/readings/<reading_uuid>/pages?start=&count=`, numbered from 1. This
  gives `add_quote` the sentences around a quote.

## What quote-mcp does with it

- **Telling anchors apart** (`src/papers.ts anchorService`). An anchor with a `reading_uuid` is
  readings-mcp's. This is checked first, so a reading's anchor is never taken for a paper's. Otherwise,
  one with a `zotero` object is papers-mcp's, and any other is corpus-mcp's. Each anchor goes back to
  the service that keeps it: retrying a failed post, following the change feed, moving a quote's ends,
  dropping it when a quote is deleted, and reading the pages around it.
- **The import job:**
  - copies the items feed,
  - moves a merged reading's work to its new UUID (the feed's `former_uuids`), or folds it into the
    work the new reading already has. A save that names the former UUID does the same before the
    import runs, since readings-mcp's answer names the reading it is now,
  - folds in the works of readings filed since,
  - posts readings' anchors that failed,
  - follows readings-mcp's anchor changes, kept under `readings_anchor_log` and `readings_anchor_seq`.
- **What a reading's quote keeps.** Its origin records the `reading` (the ReadingRef) and the
  `anchor`, with no `book`. A reading's quote saved transcribed still records its `reading`, so the
  Reader finds it. That covers readings-mcp being off, or having no text for the reading.
- **Locators** (`structuralPlace`):
  - the printed page, when `page_label` is set;
  - else the chapter or section, from `section` (`structuralLocator`, which readings-mcp's
    `cite_passage` copies);
  - else `para. N` from `paragraph`, or `para. N–M` across paragraphs;
  - else none, flagged `unpaginated`.
- **cite_quote** cites an unfiled reading's work by readings-mcp's CSL item (`GET /api/csl?reading=`:
  journal, pages, URL), under the citekey readings-mcp has for it (pinned, from Zotero, or proposed).
  It warns while the reading is unfiled. The item is kept in `reading_csl` (schema 14), first when a
  quote from the reading is saved, then again at each import. Without it, the work's own record is used.
- **holdings-mcp's counts feed** gives an unfiled reading's work `reading_uuid`, so holdings-mcp can
  join it to its `reading:<uuid>` work. A filed reading's work is sent by its Zotero item, with
  `former_work_ids` after a fold, as before.
- **search_quotes** takes `reading:<uuid>` as a work. It finds the reading's own work and the work of
  the Zotero item it's linked to. For an excerpt, that's the book's work, so the book's other quotes
  come too.

## Reader routes

These mirror `/api/papers/*`.

- `GET /api/readings/quotes?reading=reading:<uuid>` returns `{ reading, quotes, public_site,
  public_site_built_at }`. It lists the quotes saved against the reading, or whose anchor names it,
  even when they're on a book's work.
- `POST /api/readings/quotes` takes the same body as `/api/papers/quotes`, with
  `work: "reading:<uuid>"`. The Reader sends that key even for a filed reading or an excerpt, and the
  quote goes on the right work.
  - It always asks readings-mcp, even for a reading added since the last import.
  - It answers 400 when the work isn't a reading, and 503 `readings-off` when readings-mcp is off.
- `POST /api/readings/quotes/<id>/adjust` moves a quote's ends, as papers' does.
- `POST /api/readings/public` is the same as `/api/papers/public`. It takes only quote ids.
