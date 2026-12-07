# Quotes from papers (papers-mcp)

**Status: agreed with papers-mcp on 2026-12-06 (its PLAN.md, stage 5). papers-mcp built its side in
its PR #6. quote-mcp's side is `src/papers.ts`, with the routing in `src/capture.ts` and the reader
routes in `src/corpus-api.ts`.**

papers-mcp indexes the PDFs of Zotero items. It answers the same API as corpus-mcp, keyed by Zotero
item instead of Calibre book. So quote-mcp checks a paper's words, and keeps and follows its anchors,
the same way it does for a book.

## Which service checks a quote

`add_quote` sends a work to papers-mcp when the work is a Zotero item that papers-mcp has indexed a
PDF of. Every other work goes to corpus-mcp, as before.

- papers-mcp lists the items it has indexed at `GET /api/papers/items`. This feed supports an ETag.
- Each import copies the list into the `paper_items` table (schema 11), so choosing a service makes
  no request.
- An item with both an indexed PDF and a Calibre book goes to papers-mcp. Stage 6 moves papers out of
  Calibre, so papers-mcp is where they end up.
- quote-mcp doesn't ask holdings-mcp at save time. holdings-mcp reads both services; it isn't one
  that saving should depend on.

## papers-mcp's API

Base URL: `PAPERS_BASE`, by default `http://papers-mcp.localdomain:8000`. Every route is LAN only.

- **`POST /api/verify { item, text, file_page? }`**
  - `item` is `zotero:<library>/<key>`, an item key, or a citekey.
  - The answer is corpus-mcp's, with `item` (`{ library, key, title, citekey }`) in place of `book`.
    It also gives `attachment`, since a paper can have more than one PDF.
  - Errors: `no-item` (corpus-mcp's `no-book`), `no-text`, and `ambiguous`, which lists `items`.
- **Anchors** are corpus-mcp's fields, with these differences:
  - `zotero: { library, key }` and `attachment` name the source, in place of `calibre_uuid`.
  - `prefix` and `suffix` hold up to 40 characters of the PDF's text on either side of the passage.
    The public site's whole-sentence check reads them.
  - `reading` holds the wording with ligatures restored.
- **`POST /api/anchors`, `DELETE /api/anchors/<quote_id>`, `GET /api/anchors/changes?since=N`**
  work as corpus-mcp's do, with the same kinds of change and a `log` id.

## What quote-mcp does with it

- **Telling anchors apart.** An anchor that names a `zotero` item is papers-mcp's; any other is
  corpus-mcp's. Each anchor goes back to the service that keeps it: retrying a failed post, following
  the change feed, and dropping it when a quote is deleted. A change feed's entry for a quote whose
  anchor the other service keeps is passed over.
- **The import job:**
  - copies the items feed,
  - posts any papers' anchors that failed again,
  - follows papers-mcp's anchor changes from the change number it saved last time. These are kept
    under `papers_anchor_log` and `papers_anchor_seq`, apart from corpus-mcp's `corpus_anchor_*`.
- **What a paper's quote keeps.** Its origin records the `item` and the `anchor`, with no `book`.
  The quote's work is the Zotero item's work.
- **Reader routes:**
  - `GET /api/papers/quotes?item=zotero:<library>/<key>` lists the quotes saved against the item, or
    whose anchor names it, with the same fields as `/api/corpus/quotes`.
  - `POST /api/papers/quotes` saves a selection, as `POST /api/corpus/quotes` does, and names
    papers-mcp in the quote's history.
    - It always asks papers-mcp, even for a PDF indexed since the last import.
    - It answers 400 when the work isn't a Zotero item, and 503 `papers-off` when papers-mcp is off.
- **A paper's quote saved transcribed still records its Zotero `item`,** so the Reader finds it.
  That covers papers-mcp being off, not knowing the item, or having no text for it.

## Stage 6: papers moved from Calibre to Zotero (not built)

Once a Calibre paper is filed in Zotero, the Calibre work already folds into the Zotero item's work
(`followCalibreMatches`). Its quotes' anchors still point at the Calibre file, so they need moving
too. papers-mcp will list each move at `GET /api/papers/filed`:
`{ calibre_uuid, zotero: { library, key }, indexed_at, sha256 }`, plus the Calibre file's sha256.

For each quote anchored to a moved paper:

- **The files are identical (same sha256):** carry the anchor over with its source swapped, post it
  to papers-mcp, and drop it at corpus-mcp.
- **They differ:** verify the quote's text against papers-mcp again and post the new anchor. A quote
  that no longer matches is flagged for a person.
