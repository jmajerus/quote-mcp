# Unpaginated sources and non-blocking locators

**Status: accepted 2026-12-16 with revisions (rollout reordered so `label_source` ships first; Tier 1
auto-detection measured before it is enabled; only `pinned`/`pdf` labels override a caller's page;
pinned-later reconciliation for caller-supplied pages). Coordinated from the quote-mcp session; see §10 for
who builds what. Phases 0–4 are built and deployed; Phase 3 finished 2026-12-17 (§9c).**

Many ebooks in the library have no citable printed page numbers — not only native EPUB and MOBI files,
but also PDFs converted from EPUBs (Calibre `ebook-convert`, Pandoc, WeasyPrint, browser print-to-PDF),
web printouts, manuscripts, and unlabelled front matter. Today the suite treats `reflowable` as a proxy
for "has no printed pages", leaves PDFs without `/PageLabels` as raw `1..N` file positions, and rejects
`add_quote` outright when pagination metadata disagrees.

This brief sets out one contract across all five services so that:

1. **A verified passage is never rejected over pagination.**
2. **A synthetic `file_page` is never silently cited as a printed page (`p. N`).**
3. **Unpaginated sources — including EPUB-converted PDFs — fall back to standard scholarly locators
   (`chap.`, `sec.`, `para.`, or unpaginated work-level) and self-heal automatically when a file's
   pagination is pinned later.**

---

## 1. Problems in the current contract

1. **Hard save rejections (`page-mismatch`) in `quote-mcp/src/capture.ts` (`checkPages`):**
   - Passing `page_label` for any source whose `verify` returns `page_label: null` (EPUB, MOBI, unlabelled
     front matter, or an unpaginated PDF) refuses the save (`Nothing was saved`).
   - Passing a real printed `page_label` (checked via `render_page`, as `corpus-mcp`'s own outline note
     recommends) against an unpinned or `pin_pending` PDF refuses the save, because `verify` still returns
     the raw `file_position`.
   - Passing `file_page` off by one (common when reading a range around a search hit and quoting a sentence
     that starts on the next page) refuses the save even though `verify` found the exact passage.
2. **No way to mark a PDF unpaginated:**
   - `corpus-mcp` and `papers-mcp` `pin_page_labels` accept only arabic/roman ranges or `clear: true`.
   - A PDF converted from an EPUB has `reflowable = 0` and MuPDF labels `"1"`, `"2"`, …, so it is treated
     as a paginated PDF with `file_position` labels.
   - Neither service sends `label_source` on `POST /api/verify`, so `quote-mcp` cannot distinguish a
     pinned or PDF-declared printed page from an unverified file position.
3. **Inconsistent fallback and one-way relabelling:**
   - `corpus-mcp`'s `cite_passage` falls back to emitting `file_page` as a CSL `page` locator when a PDF
     has `label = null` (`src/tools.ts`), contradicting `quote-mcp` and `library.md`.
   - `quote-mcp`'s `relabel()` (`src/capture.ts`) only updates `page A → page B`; it does not transition
     `page → chapter/section/none` when a PDF is marked unpaginated, nor `chapter/section/none → page`
     when printed pages are later pinned.
   - Every non-page structural locator is forced into `chap. …` (producing `chap. Introduction`,
     `chap. Appendix A`), even though `quote-mcp/src/citations.ts` already supports `sec.` and `para.`.
   - `no_locator` conflates missing pages on paper books (shelf-session worklist) with inherently
     unpaginated sources that have no outline.
   - Transcribed `add_quote` saves ignore locator kinds (`locatorKind: "page"` hardcoded), turning
     `page_label: "chap. 3"` into `p. chap. 3`.

---

## 2. Principles

1. **Text verification is the save gate; pagination is metadata.** Once `corpus-mcp` or `papers-mcp`
   matches the passage, the quote and its anchor are valid. Pagination disagreements produce warnings
   and the most honest locator available — never a failed save.
2. **Capabilities stay with the material.** `corpus-mcp` and `papers-mcp` decide what a file's page
   labels represent (`label_source`); `quote-mcp` decides how to store, flag, relabel, and cite them.
3. **Never cite `file_page` as `p. N`.** `file_page` remains strictly a reading/anchor coordinate in
   `position` and `anchor` (for Reader links, re-anchoring, and quote ordering).
4. **Scholarly fallback ladder (Chicago 18th ed. §14.160 / CSL / Pandoc):**
   1. `page` — trusted printed page (`p. 44`, `pp. 44–45`), including EPUB print `page-list` if ever
      extracted.
   2. `chapter` — numbered chapter (`chap. 7`).
   3. `section` — numbered subsection (`sec. 7.2`) or named heading / front-or-back matter
      (`sec. Introduction`, `sec. Appendix A`; Pandoc `{sec. Introduction}`).
   4. `paragraph` — explicit paragraph locator (`para. 12`) when provided by a person/note or short
      unpaginated work.
   5. `none` — work-level citation (`[@key]`) when a source is genuinely unpaginated and has no outline.

---

## 3. Shared wire contract (`label_source`)

### Vocabulary

Both `corpus-mcp` and `papers-mcp` adopt one `LabelSource` enum:

| `label_source` | Meaning | Trusted for `p. N`? |
|---|---|---|
| `"pinned"` | Printed numbering confirmed via `pin_page_labels` | Yes |
| `"pdf"` | Non-trivial `/PageLabels` dictionary in the PDF | Yes |
| `"inferred"` | Printed numbering inferred with strong folio/contents agreement (`@jmajerus/pdf-text`) | Yes |
| `"zotero_pages"` | Exact page-count match from Zotero's `pages` field (`papers-mcp`) | Yes |
| `"file"` | Raw `1..N` file positions; no `/PageLabels`, no pin, no folio/contents evidence | **No** |
| `"unpaginated"` | Source has no citable printed pages (native EPUB/MOBI, auto-detected converter PDF, or pinned `unpaginated: true`) | **No** |

*(In `corpus-mcp`, `"file_position"` in `get_book_outline`'s `page_labels.source` is renamed to `"file"`
for parity with `papers-mcp`; the old `pin_pending` / `pin_for_other_file` values move to
`page_labels.pin.state` (`applied`, `pending`, `for_other_file`) — corpus-mcp PR #69. On `/api/verify` and
`Anchor`, the wire value is always one of the six values above. While a pin is waiting for the refresh to
clear it, `corpus-mcp` sends `"file"` with no labels, since the stored labels may still be the pin's.)*

### `POST /api/verify` response (both `corpus-mcp` and `papers-mcp`)

Add `label_source` to the `match: true` response and to `anchor`:

```json
{
  "match": true,
  "exact": true,
  "text": "…",
  "locator": "p. 40",
  "file_page": 54,
  "end_file_page": 54,
  "page_label": "40",
  "end_page_label": "40",
  "label_source": "inferred",
  "section": "Part One › Chapter 2: The Glass Office",
  "anchor": {
    "calibre_uuid": "…",
    "sha256": "…",
    "start_page": 53,
    "start_offset": 120,
    "end_page": 53,
    "end_offset": 340,
    "page_label": "40",
    "end_page_label": "40",
    "label_source": "inferred",
    "section": "Part One › Chapter 2: The Glass Office",
    "prefix": "…",
    "suffix": "…",
    "text": "…"
  },
  "book": { "…" }
}
```

Rules for `page_label` and `locator` on `/api/verify`:

- When `label_source` is `"pinned"`, `"pdf"`, `"inferred"`, or `"zotero_pages"`: `page_label` /
  `end_page_label` carry the printed labels (or `null` for unlabelled pages such as covers/front matter
  before a pinned range); `locator` is `"p. <start>"` / `"p. <start>–<end>"` when `page_label` is non-null.
- When `label_source` is `"unpaginated"`: `page_label`, `end_page_label`, and `locator` are all `null`.
- When `label_source` is `"file"`: `page_label` and `end_page_label` are `null` (or if omitted/kept on
  `pages.label`, `verify` sends `page_label: null, locator: null, label_source: "file"` so older
  `quote-mcp` builds never mistake a file position for a printed page).

**Today both services send file positions as `page_label`** for a PDF with no labels (`corpus-mcp`'s
`file_position` source; `papers-mcp`'s `"file"` source stores `"1".."N"` in `pages.label`). A `quote-mcp`
that cannot see `label_source` therefore cannot tell a printed page from a file position. That is why
`label_source` ships first (Phase 0, §8), before `quote-mcp` stops refusing label disagreements.

Phase 0 needs no new detection: `papers-mcp` already stores `files.label_source`; `corpus-mcp` derives it
from what `printed-pages.ts` already decides (reflowable → `unpaginated`, `pdf` → `pdf`, `pinned` and
`pin_pending` → `pinned` with the pin applied in memory per §5.2, `file_position` → `file`). In
`corpus-mcp`'s `verifyPassage`, derive `label_source` from `books.label_source` or a lightweight
`SELECT page_index, label` query — not `allPages()`, which reads full book text on every verify call.

### `GET /api/anchors/changes`

Each `anchor` object in the change feed carries `label_source` alongside `page_label`, `end_page_label`,
and `section`. Whenever `pin_page_labels` changes a file's labels (including marking `unpaginated: true`
or pinning real ranges onto a previously `file`/`unpaginated` PDF), the service updates its `anchors`
rows and emits `reanchored` changes with the new `page_label`, `end_page_label`, and `label_source`.

In `corpus-mcp`, `reanchorAnchors()` (`src/anchors.ts`) must also compare `page_label`, `end_page_label`,
and `label_source` — not only `section` — when `book.sha256 === r.sha256` (matching `papers-mcp`'s
`sameAnchor()` check). Otherwise Phase 0's first refresh will not emit `label_source` / `page_label: null`
for existing unpinned anchors, and Phase 3's `inferred` / Tier 1 rollout will not propagate anchor changes.

---

## 4. `@jmajerus/pdf-text` changes

Shared by `corpus-mcp` and `papers-mcp`:

1. **Extract PDF document metadata in `extractDocument` (`packages/pdf-text/src/extract.ts`):**
   - For PDFs, read MuPDF's `info:Producer` and `info:Creator` (`doc.getMetaData("info:Producer")`,
     `doc.getMetaData("info:Creator")`) and return `metadata?: { producer: string | null; creator: string | null }`
     on `ExtractedDocument`.
   - Changing metadata alone does not change text offsets, so `EXTRACTOR_VERSION` does not need a
     breaking bump (backfill on refresh or inspect lazily from the PDF when absent).
2. **Two-tier unpaginated detection in `packages/pdf-text/src/page-labels.ts`:**
   - **Tier 1 — Auto-mark `"unpaginated"`** when *all three* hold:
     1. `Producer` or `Creator` matches an unmistakable reflow/ebook/web-to-PDF converter:
        `calibre`, `ebook-convert`, `wkhtmltopdf`, `Chromium` / `Chrome` / `Skia/PDF` (browser print),
        `HeadlessChrome`.
     2. The PDF has no real `/PageLabels` dict (`positionsOnly(pages)` is true).
     3. `inferNumbering(pages, contents)` finds zero folio/contents agreement (`numbering === null`).
   - **Tier 2 — Hint only (`unpaginated_hint: true`, stays `"file"`)** when `positionsOnly` is true
     and `numbering === null`, and `Producer`/`Creator` is ambiguous (`Pandoc`, `WeasyPrint`, `Prince`,
     `Ghostscript`, `LibreOffice`, or missing/stripped).
   - A manual `pin_page_labels` pin always overrides auto-detection in either direction.
   - **Tier 1 ships behind a switch, off by default.** Turning it on relabels every matching PDF's
     anchors on the next refresh, and `quote-mcp` follows them without review. Before it is enabled, a
     dry run (a `corpus-mcp` CLI report) lists the PDFs Tier 1 would mark, grouped by producer, with
     the number of saved quotes anchored in each; `quote-mcp locators` shows the locator changes those
     re-anchors would make. Tier 2 hints are report-only and safe to ship on.
   - Version: `papers-mcp` takes `@jmajerus/pdf-text` from a release tarball (`pdf-text-v1.1.0`), and
     `corpus-mcp` from its workspace package (`1.0.0`). This work needs a new pdf-text release before
     `papers-mcp` can adopt it.
   - **Adjusted while building (corpus-mcp, 2026-12-16):**
     - *Margins.* corpus-mcp's index stores page text without running heads and folios, so inference
       from the index misses running-head folios. Detection, and the dry run, re-read the PDF with
       margins (`margins: true`); Phase 3 decides at extraction, with a one-off backfill.
     - *Producer and Creator.* wkhtmltopdf and older calibre name the converter only in `Creator`
       (`Producer` is "Qt 4.8.x"), so the index keeps both (`pdf_producer`, `pdf_creator`; NULL = not read
       yet, '' = the PDF has none), backfilled by the refresh under a time budget.
     - *Three producer classes.* Converter → Tier 1. Ambiguous or missing/blank → Tier 2 hint. Anything
       else (Acrobat, InDesign, ABBYY, Word, …) → no hint: a scan whose folios weren't found shouldn't be
       told to pin unpaginated.
     - *Skia/PDF* is also Google Docs' export and Android's print output; it stays a converter, and the
       dry run groups by matched pattern and full producer string so they can be told apart.
     - *Dry run* separates `inferred` at offset 0 (only the source changes; labels stay) from offset ≠ 0
       (labels shift).
3. **Shared `decideBookLabels` / `decideLabels` helper:**
   - Unifies `papers-mcp/src/labels.ts` and `corpus-mcp/src/printed-pages.ts` around one priority order:
     `pinned` (either `ranges` or `unpaginated`) → `pdf` → `inferred` → `zotero_pages` (papers only) →
     auto-detected `unpaginated` (Tier 1) → `file` (with `unpaginated_hint` when Tier 2).

---

## 5. `corpus-mcp` and `papers-mcp` changes

### 5.1 Schema

- **`corpus-mcp` (`src/db.ts`, `src/data.ts`):**
  - `books`: add `label_source TEXT` (Phase 0; written by the refresh; reflowable books get
    `'unpaginated'`), and `pdf_producer TEXT` and `pdf_creator TEXT` (Phase 2, with the detection that uses them).
  - `page_label_pins`: add `unpaginated INTEGER NOT NULL DEFAULT 0`.
    - `unpaginated = 0, ranges = '[...]'`: pinned printed numbering.
    - `unpaginated = 1, ranges = '[]'`: pinned as unpaginated (every page's `label` becomes `NULL`,
      `books.label_source = 'unpaginated'`).
    - `unpaginated = 0, ranges = '[]'`: existing pending-clear sentinel (reverts to automatic decision
      and deletes the pin row on refresh).
  - `anchors`: add `label_source TEXT`.
- **`papers-mcp` (`src/db.ts`):**
  - `files.label_source` already exists; add `"unpaginated"` as a valid value. Add `pdf_producer TEXT`.
  - `label_pins`: add `unpaginated INTEGER NOT NULL DEFAULT 0`. (`clear: true` continues to delete the
    row and recompute immediately.)
  - `anchors`: add `label_source TEXT`.

### 5.2 `pin_page_labels`

Extend the tool schema in both servers with:

```ts
unpaginated: z.boolean().optional().describe(
  "Mark this PDF as having no citable printed page numbers (e.g. converted from an EPUB or web page); quotes from it are cited by chapter/section instead."
)
```

- Mutually exclusive with `ranges`, `file_page` + `page_label`, and `clear: true`.
- Refused on native reflowable books (`EPUB`/`MOBI` are already unpaginated).
- In `papers-mcp`: applies immediately (as `pin_page_labels` already does) and relabels anchors.
- In `corpus-mcp`:
  - Stored in `page_label_pins` and applied to the index and anchors on the next refresh (~10 min),
    **and**
  - **Immediate `pin_pending` effect in `verifyPassage` (`src/anchors.ts`):** when answering
    `POST /api/verify`, check `pageLabelPin(c.data, book.uuid)` for the current `sha256`. If a pin
    exists and hasn't been written to the read-only index yet, compute the page's label and
    `label_source` (`"pinned"` or `"unpaginated"`) from the pin in memory. This eliminates the
    10-minute window where `add_quote` disagrees with a pin that was just recorded.

### 5.3 Promote `inferred` labels in `corpus-mcp`

During indexing/refresh, `corpus-mcp` runs the shared label decision (`pinned` → `pdf` → `inferred` →
Tier 1 `unpaginated` → `file`). Most genuine book PDFs without `/PageLabels` have printed folios or a
printed table of contents and immediately get `label_source = "inferred"` with accurate `pages.label`,
leaving `label_source = "file"` primarily for scans without folios and ambiguous converted PDFs.

### 5.4 `cite_passage` and `get_book_outline` / `get_paper_outline`

- **`cite_passage` (`corpus-mcp/src/tools.ts`, and `papers-mcp/src/papers.ts` likewise):** stop falling back to `String(from)` when `first.label`
  is `null`. When `label_source` is `"unpaginated"` or `"file"` (or `first.label` is `null`), return
  `locator: null` (or a structural `{ label: "chapter" | "section", locator }` from `section`), include
  `label_source` in `position`, and add a clear warning.
- **`get_book_outline` / `get_paper_outline`:** report `page_labels.source` using the unified enum.
  When `source === "unpaginated"`, explain whether it was native reflowable, auto-detected (naming the
  PDF producer), or pinned. When `source === "file"` with `unpaginated_hint: true`, suggest checking one
  page with `render_page` and calling either `pin_page_labels(file_page, page_label)` or
  `pin_page_labels(unpaginated: true)`.
- **Reader (`@jmajerus/reader`):** no change needed to save selections — it already sends `file_page`
  (`page`) without `page_label`. Where `p.label` is `null`, the page header already omits `Printed …`
  and shows `Page N · <section>`.

---

## 6. `quote-mcp` changes

### 6.1 Non-blocking `checkPages()` and `planQuote()` (`src/capture.ts`)

Replace the throwing `checkPages()` gate with a warning-producing resolver. `add_quote` still rejects
only on:
- empty or > 2,000-character text,
- malformed `file_page` (not integer ≥ 1),
- contradictory deprecated `page` and `page_label` in the same call,
- `no-match`, `ambiguous`, `corpus-unavailable`, `papers-off`, or `not-extendable`.

Once `verify` returns `match: true`, the quote **always saves** according to this matrix:

| `v.label_source` (default if omitted by older server*) | Caller passed `page_label` | Caller omitted `page_label` | Flags added |
|---|---|---|---|
| **Authoritative** (`pinned`, `pdf`) & `v.page_label != null` | Store **source's** `v.page_label` (`kind: 'page'`). If caller's disagrees (`!sameLabel`), add warning: *"Source prints p. X, not p. Y; saved as p. X."* | Store `v.page_label` (`kind: 'page'`). | none |
| **Derived** (`inferred`, `zotero_pages`) & `v.page_label != null` | If caller's agrees, store it. If it disagrees, **store the caller's** `page_label` (the caller may have looked at the page; these sources are heuristics) and warn: *"The source's numbering (inferred) puts this on p. X; kept your p. Y. Pin the numbering if X is right."* | Store `v.page_label` (`kind: 'page'`). | `page_disagrees` on disagreement |
| **Trusted** & `v.page_label == null` (unlabelled page, e.g. cover/front matter before pinned range) | Store caller's `page_label` (`kind: 'page'`) with warning: *"This page has no printed label in the source; kept your page_label \"Y\"."* | Structural fallback (`section`/`chapter`/`none`). | `no_locator` only if `none` |
| **`"unpaginated"`** (EPUB, MOBI, unpaginated PDF) | Ignore `page_label`, store structural fallback (`chapter`/`section`/`none`), and warn: *"This source has no printed page numbers, so page_label \"Y\" was not used; located as …."* | Structural fallback (`chapter`/`section`/`none`). | `unpaginated` if `none` (not `no_locator`) |
| **`"file"`** (unverified PDF positions, no folios/pin) | **Store caller's `page_label`** (`kind: 'page'`) — caller may have checked `render_page` — with warning: *"Kept your page_label \"Y\" because this PDF's page numbering isn't pinned yet; run pin_page_labels so future quotes get it automatically."* | Structural fallback (`chapter`/`section`/`none`) + warning that PDF page numbering is unverified. | `unverified_page` (plus `no_locator` only if `none`) |

*\*Backwards compatibility with a `corpus-mcp` or `papers-mcp` that omits `label_source`: a non-null
`v.page_label` may be a file position (§3), so it is **not** trusted over the caller. When `label_source` is
absent, `quote-mcp` relaxes only the cases that are safe without it — `v.page_label == null` (structural
fallback, as the `"unpaginated"` row) and a `file_page` hint off from the verified anchor — and keeps
refusing a `page_label` that disagrees with a non-null `v.page_label` (`page-mismatch`, as today). Phase 0
(§8) is expected to be deployed before Phase 1, so this path is a safety net, not the normal case.*

**"Trusted" elsewhere in this brief** means any of `pinned`, `pdf`, `inferred`, `zotero_pages`: their
labels may be cited as `p. N` and clear `unverified_page`. Only `pinned` and `pdf` override a caller.

**`file_page` handling:**
- Sent to `verify` as the search hint, as today.
- If `files` is known and `pages.hint` is outside `[files.start, files.end]`, **do not reject**; save at
  the verified anchor and add a warning: *"Passage was found on file_page 81 (hint was file_page 80);
  saved at file_page 81."*

**HTTP Reader routes (`src/corpus-api.ts`):**
- `POST /api/corpus/quotes` and `POST /api/papers/quotes` inherit the same behavior through `addQuote`
  and stop returning `422 page-mismatch` for verified passages.

### 6.2 Schema 12: expanded `locator_kind` (`src/db.ts`, `src/queries.ts`)

Expand `quotes.locator_kind` (via existing `rebuildQuotes(db)` migration pattern):

```sql
locator_kind TEXT NOT NULL DEFAULT 'none'
  CHECK (locator_kind IN ('page', 'kindle', 'chapter', 'section', 'paragraph', 'none'))
```

Display (`locatorText` in `src/queries.ts`):

| `locator_kind` | `locatorText` | CSL `cite_quote.locator` | Pandoc (`pandocLocator`) |
|---|---|---|---|
| `page` | `p. 44` / `pp. 44–45` | `{ label: "page", locator: "44" }` | `p. 44` / `pp. 44–45` |
| `chapter` | `chap. 7` | `{ label: "chapter", locator: "7" }` | `chap. 7` |
| `section` | `sec. 7.2` / `sec. Introduction` | `{ label: "section", locator: "7.2" }` | `sec. 7.2` / `{sec. Introduction}` |
| `paragraph` | `para. 12` | `{ label: "paragraph", locator: "12" }` | `para. 12` |
| `kindle` | `Kindle loc. 208` | `null` | `Kindle loc. 208` |
| `none` | `null` | `null` | *(omitted)* |

*(Note: `src/citations.ts` already maps `chap`, `sec`, and `para` in `LOCATOR_LABEL` and supports
braced locators like `{sec. Introduction}`.)*

### 6.3 Structural locator extraction (`structuralLocator` replacing `chapterLocator`)

Given `section` (outline titles joined with `" › "`), strip invisible Unicode break hints as today and
pick the most specific useful locator:

1. Walk from deepest title upward looking for a leading number:
   - Dotted / hierarchical number (`7.2 Watching`, `2.3.1 Scope`) → `{ kind: "section", value: "7.2" }`.
   - Explicit section/part prefix (`Section 3`, `§ 4`, `Part II`) → `{ kind: "section", value: "3" }`
     (or `{ kind: "chapter", value: … }` when explicitly `Chapter N`).
   - Explicit or bare chapter number (`Chapter 1`, `CHAPTER SEVEN`, `Chapter IV`, `7 Watching`,
     `Seven - Reconciliation`) → `{ kind: "chapter", value: "1" | "7" | "IV" }`.
     - If a deeper unnumbered subheading sits beneath that chapter (`7 Watching › The Glass Office`),
       the full path stays in `position.section` and `comment` (`Section: …`), while the locator stays
       cleanly `chap. 7` (concise and stable for CSL).
2. If no title in the path is numbered (`Part One › Introduction`, `Preface`, `Appendix A`,
   `The Glass Office`):
   - Return `{ kind: "section", value: "<deepest title>" }` → `sec. Introduction` (`{sec. Introduction}`
     in Pandoc), avoiding awkward `chap. Introduction` / `chap. Preface` / `chap. Epilogue`.
3. Existing saved quotes with `locator_kind = 'chapter'` are **not** forcibly rewritten on migration
   (stability for existing drafts); `quote-mcp locators` dry-run can optionally show updates for
   unedited quotes when desired.
4. `chapterLocator` has three callers, all moving to `structuralLocator`:
   - `planQuote` (`src/capture.ts`) — new saves get `section` for unnumbered headings.
   - `fillChapterLocators` (`src/capture.ts`) — it recomputes `chapter` rows with `edited = 0` and
     "corrects" ones that differ. It must **not** turn an existing `chap. Introduction` into
     `sec. Introduction` (point 3): when the old row is `chapter` and the new result is a `section` of the
     same title, leave it alone.
   - `src/adjust.ts` (is the quote's locator still the one its anchor gives?) — accepts the old
     `chapter` form or the new `structuralLocator` result as matching, so pre-Schema-12 quotes stay
     adjustable.

### 6.4 Flags and worklists: `unverified_page`, `unpaginated`, and `page_disagrees`

Add three distinct flags (and worklist queues in `QUEUES`):

- **`unverified_page`**: set whenever a verified quote is saved from a PDF whose `label_source === "file"`,
  whether or not a `page_label` was supplied (a caller's page is not one the service has confirmed).
  - `cite_quote` warns:
    - when `locator_kind === "page"`: *"This PDF's printed page numbering hasn't been verified; cited using
      the supplied page (check with render_page and pin_page_labels, or mark it unpaginated)."*
    - otherwise: *"This PDF's printed page numbering hasn't been verified; cited by chapter/section (check
      a page with render_page and pin_page_labels, or mark it unpaginated)."*
  - For a quote with a `page` locator (the caller's page), clearing follows §6.5's caller-supplied rule.
  - Otherwise cleared automatically when `followAnchors` receives a `reanchored` change with a trusted
    `label_source` or `"unpaginated"`, or when a person edits the locator.
- **`unpaginated`**: set when a verified quote has `locator_kind = 'none'` because
  `label_source === "unpaginated"` *and* the source had no usable `section`.
  - **Does not** set `no_locator`, keeping the `no_locator` worklist focused on paper books whose pages
    can actually be looked up on the shelf.
  - **Does not** downgrade quote `grade` from `"A"` to `"B"` (`src/edits.ts`, `src/import.ts`,
    `src/parse.ts`); `unverified_page` and `page_disagrees` do downgrade to `"B"`.
  - `cite_quote` warns softly: *"This edition has no printed page numbers or chapter outline; cite the
    work without a page."*
- **`page_disagrees`**: set when the caller's `page_label` was kept over a derived (`inferred` /
  `zotero_pages`) label it disagreed with (§6.1), or when a caller-supplied page conflicts with an
  authoritative `unpaginated` anchor change (§6.5). Cleared when a pin is followed (§6.5) or a person
  edits the locator.

New flags are wired through every flag touchpoint: `QUEUES` (`src/queries.ts`), `QUEUE_LABEL`
(`src/web.ts`), the `flag` enum on `search_quotes` (`src/mcp.ts`), the flag type in `src/parse.ts`, the
`worklist` description, `editQuote()` (`src/edits.ts`, clearing all three when a person edits the locator),
and `extendQuote()` (`src/capture.ts`, clearing and recomputing them alongside `no_locator`).

### 6.5 Bidirectional `relabel()` and `quote-mcp locators`

Extend `relabel()` in `src/capture.ts` (called by `followAnchors`) so unedited quotes whose locator
still matches what the *previous* anchor gave follow **any** transition when a book or paper is pinned
or re-indexed:

| Before anchor | After anchor | Quote update (if unedited & still matching before) |
|---|---|---|
| `page` (`"41"`) | `page` (`"27"`) | `page "41"` → `page "27"` *(existing behavior)* |
| `page` (`"41"`) | `unpaginated` (`page_label: null`) | `page "41"` → `structuralLocator(after.section)` (or `none` + `unpaginated` flag) |
| `chapter`/`section`/`none` (`unverified_page` or `unpaginated`) | trusted `page` (`"27"`) | → `page "27"`, clear `unverified_page`, `unpaginated`, `no_locator` |
| `chapter`/`section`/`none` (`unverified_page`) | `unpaginated` (`page_label: null`) | keep structural locator (or refresh from `after.section`), clear `unverified_page`, set `unpaginated` if `none` |
| `unpaginated` (`section` changed) | `unpaginated` (better `section`) | update `chapter`/`section` locator |

**Caller-supplied pages (`unverified_page` or `page_disagrees` with `locator_kind = 'page'`).** The old
anchor gave no page (`file`) or a different one, so the "still matches the previous anchor" test can't
apply. When a change arrives with an authoritative `label_source` (`pinned`, `pdf`):

- the new `page_label` agrees with the stored page → keep it, clear the flag, history entry;
- it disagrees → **leave the page alone**, keep the flag, and the quote appears in the flag's worklist
  queue with both pages, for a person to decide;
- the change is `unpaginated` → the quote's page came from the caller, who says it's printed there; keep
  the page, replace `unverified_page` with `page_disagrees` (so it stays visible in the worklist for a
  person to decide rather than losing its flag silently on an automated refresh), and report it in
  `quote-mcp locators` output.

**Backfill for quotes saved before Phase 0 (and `fillPageLocators` coordination).** Phase 0's first
refresh re-anchors every existing anchor with `label_source`, and today's `quote-mcp` stores the new
anchor without relabelling (its `relabel()` skips a null `page_label`). So by Phase 1, a quote saved as
`p. 41` from a `file` PDF no longer has an old anchor saying `"41"`. Phase 1 adds a `quote-mcp locators`
pass (dry run unless applied) for these: a verified, unedited `page` quote whose current anchor has
`label_source` `file` or `unpaginated`, and whose locator equals the anchor's file positions
(`start_page + 1`, through `end_page + 1`), gets the structural locator and `unverified_page` (for `file`)
or `unpaginated` (when `none`), with a history entry. A page that doesn't equal the file position (someone
supplied it) is kept and gets `unverified_page`. In the same pass, extend `fillPageLocators()` so it also
promotes unedited `chapter`/`section`/`none` quotes whose current anchor now carries a trusted `page_label`,
and skips `file`/`unpaginated` anchors instead of treating their null `page_label` as a missing page.

The backfill **skips a quote with a pending locator proposal** (`propose_quote_fix`): a person is already
deciding its page, and a structural locator would make the proposal stale. It lists such quotes as left
for review. (First live case, papers-mcp Phase 0 deploy 2026-12-16: quotes 916 and 917 on
`benjamin2004doer`, `p. 3`/`p. 4` from file positions, each with a pending proposal for the printed page.)

Every transition writes a `locator` history entry naming the service and change sequence number. A
locator edited by a person (`edited = 1` or differing from the previous anchor's derived locator) is
never overwritten; `quote-mcp locators` lists it as left alone.

### 6.6 Transcribed quotes, Zotero notes, `propose_quote_fix`, and public work-page ordering

- **`add_quote` (`src/mcp.ts`, `src/capture.ts`):**
  - Add optional `locator` parameter (`"chap. 3"`, `"sec. Introduction"`, `"para. 4"`, `"Kindle loc. 208"`,
    or `"p. 44"`) for transcribed quotes (books without indexed text). For verified quotes, ignore with a
    warning if it disagrees with the source, just like `page_label`.
  - In `transcribed()` (`src/capture.ts:713`), parse `args.locator ?? pages.label` through `parseLocator`
    (which gains `sec.` / `section` and `para.` / `paragraph` support in `src/edits.ts`) instead of
    hardcoding `locatorKind: "page"`.
- **Zotero note parser (`src/parse.ts`):**
  - Extend `LOCATOR` / `ANY_LOCATOR` / `readLocator` to recognize trailing `(chap. …)`, `(sec. …)`, and
    `(para. …)` alongside `(p. …)` and `(Kindle loc. …)`.
- **Public snapshot ordering (`src/snapshot.ts`):**
  - In `pageOf()`, when `locator_kind !== 'page'`, fall back to the quote's current anchor
    `start_page + 1` (if verified) for the numeric `records.page` sort key — keeping quotes on a work's
    public page in reading order without displaying `file_page` anywhere.

---

## 7. `iasp-mcp` and `authoring-skills` changes

### `iasp-mcp` (`src/quote-check.ts`)

- Extend `normLocator()` to normalize `para.` / `paragraph` / `¶` → `para.` and `pt.` / `part` → `pt.`.
- In `locatorsAgree(cited, saved)`, treat `chap. X` and `sec. X` as agreeing whenever `X` is the same,
  numbered or not (so drafts citing `chap. Introduction` or `chap. 7.2` stay clean against `sec. Introduction`
  or `sec. 7.2`, and vice versa). Broadened from "unnumbered headings only" during review: `quote-mcp` can
  move an old `chap.` quote to `sec.` when its anchor changes (§6.5). Pandoc braces are ignored on both
  sides (`{sec. Introduction}` = `sec. Introduction`). Built in iasp-mcp PR #33.
- When `saved.locator` is absent on a quote from an unpaginated work, keep `locator: "absent"` as clean
  (no warning), matching current behavior.

### `authoring-skills` (`*/library.md`, `cited-article/SKILL.md`)

- Update **Two page numbers** in `library.md`:
  - Note that PDFs converted from EPUBs or web pages can also be `unpaginated` (`page_label: null`).
  - Document `label_source` (`pinned`, `pdf`, `inferred`, `zotero_pages`, `file`, `unpaginated`) and
    `pin_page_labels(..., unpaginated: true)`.
  - Clarify that `file_page` passed to `add_quote` is a search hint and that `page_label` should be
    omitted unless citing a verified printed page (e.g., checked via `render_page` on an unpinned PDF).
- Update **Citations** in `cited-article/SKILL.md`:
  - Follow `cite_quote`'s `locator_text` (`p. N`, `chap. N`, `sec. N`, `{sec. Title}`, or none for
    unpaginated works with no outline); never cite `file_page`.

---

## 8. Rollout order and backwards compatibility

Each step is independently deployable and safe while other services are still on the previous release:

0. **Phase 0 — `label_source` on the wire (`corpus-mcp`, `papers-mcp`), no new detection:**
   - Send `label_source` on `/api/verify`, `anchor`, and `/api/anchors/changes`, derived from what each
     service already decides (§3); store it on `anchors` and have `corpus-mcp`'s `reanchorAnchors()` emit
     changes when `page_label`, `end_page_label`, or `label_source` changes on an unchanged `sha256`.
   - For a `file` source, send `page_label: null` and `locator: null` (§3).
   - Add `pin_page_labels(unpaginated: true)` (§5.2) and `corpus-mcp`'s in-memory `pin_pending` on verify.
   - `corpus-mcp`'s and `papers-mcp`'s `cite_passage` stop citing `file_page` as a page (§5.4).
   - Safe with today's `quote-mcp`: it already treats `page_label: null` as "cite by chapter".
1. **Phase 1 — `quote-mcp` (non-blocking saves + Schema 12), after Phase 0 is deployed:**
   - Make `checkPages()` warning-only per §6.1 (with the conservative fallback when `label_source` is
     absent).
   - Add Schema 12 (`section`, `paragraph`), `structuralLocator()`, `unverified_page` / `unpaginated`
     flags, bidirectional `relabel()`, transcribed `locator` support, `parse.ts`, and `snapshot.ts`
     reading-order fallback.
   - *Result:* no `page-mismatch` save rejections for verified passages.
2. **Phase 2 — `@jmajerus/pdf-text` (in `corpus-mcp/packages/pdf-text`), then a release:**
   - Add PDF `Producer`/`Creator` extraction, two-tier unpaginated detection (Tier 1 behind a switch,
     off), and the shared label decision helper. Publish a pdf-text release for `papers-mcp`.
3. **Phase 3 — `corpus-mcp` and `papers-mcp` adopt the shared decision:**
   - Promote `inferred` labels in `corpus-mcp`; Tier 2 hints in both outlines.
   - Run the Tier 1 dry run (§4) and review it with the owner. Only then enable Tier 1 and refresh;
     existing EPUB→PDF quotes with synthetic `file_position` labels re-anchor and flow through
     `quote-mcp`'s bidirectional `relabel()`.
4. **Phase 4 — `iasp-mcp` and `authoring-skills`:**
   - Update `locatorsAgree()` in `iasp-mcp` and refresh `library.md` + `cited-article/SKILL.md`.

---

## 9. Acceptance tests

- **Save never rejected on matched text:**
  - `add_quote` with `page_label: "81"` on an EPUB or `unpaginated` PDF saves with structural locator
    and returns a warning (no `page-mismatch`).
  - `add_quote` with `file_page: 80` when passage is on `file_page: 81` saves at `81` with a warning.
  - `add_quote` with `page_label: "27"` on a `label_source: "file"` PDF saves `p. 27` with a pin
    reminder.
  - `add_quote` with `page_label: "99"` on a `label_source: "pinned"` PDF printing `"40"` saves `p. 40`
    with a warning naming both.
  - `add_quote` with `page_label: "27"` on a `label_source: "inferred"` PDF inferring `"28"` saves `p. 27`
    with `page_disagrees`.
  - With `label_source` absent (an old server), `page_label: "27"` against `v.page_label: "41"` is still
    refused (`page-mismatch`); against `v.page_label: null` it saves with a structural locator.
- **Caller-supplied pages after a pin:**
  - `p. 27` + `unverified_page`, then pinned so the passage prints `27` → flag cleared, page kept.
  - Same, pinned so it prints `28` → page kept, flag kept, listed in the worklist with both pages.
  - Same, pinned `unpaginated: true` → page kept, `unverified_page` replaced by `page_disagrees` so it
    stays in the worklist for review.
- **Migration stability:** an existing `chap. Introduction` (`edited = 0`) is unchanged by
  `fillChapterLocators` after `structuralLocator` lands.
- **Tier 1 gating:** with the switch off, a Calibre-produced PDF stays `file` (with the hint), and the
  dry run lists it with its quote count.
- **No silent fake page numbers:**
  - `add_quote` without `page_label` on a `label_source: "file"` PDF stores `chapter`/`section` (or
    `none`) + `unverified_page` flag, never `p. <file_page>`.
  - `corpus-mcp`'s `cite_passage` on an `unpaginated` or `file` PDF returns `locator: null` + warning,
    never `{ label: "page", locator: "<file_page>" }`.
- **Two-tier EPUB→PDF detection & pinning:**
  - Calibre-produced PDF with `positionsOnly` and zero folios auto-detects as `label_source: "unpaginated"`.
  - Pandoc/unknown-producer PDF with `positionsOnly` and zero folios stays `label_source: "file"` with
    `unpaginated_hint: true`.
  - `pin_page_labels(..., unpaginated: true)` sets `label_source: "unpaginated"`, clears `pages.label`,
    and emits `reanchored` anchor changes; `pin_page_labels(..., file_page, page_label)` overrides an
    auto-detected `unpaginated` PDF back to `pinned`.
  - `corpus-mcp`'s `/api/verify` reflects a newly pinned numbering before the next refresh runs.
- **Bidirectional relabelling in `quote-mcp`:**
  - `page` → `chapter`/`section`/`none` when a PDF is marked `unpaginated: true`.
  - `chapter`/`section`/`none` (+ `unverified_page`) → `page` (flag cleared) when printed pages are pinned.
  - Person-edited locators are preserved across both transitions.
- **Draft compatibility:**
  - `quote-mcp`'s `citations.ts` expands `[@key, sec. 7.2]`, `[@key, {sec. Introduction}]`, and
    `[@key, para. 4]`.
  - `iasp-mcp`'s `locatorsAgree()` accepts `chap. Introduction` against `sec. Introduction` and
    recognizes `para.` / `pt.`.

---

## 9b. Phase 2 dry run and Phase 3 decisions (owner, 2026-12-16)

The dry run (corpus-mcp PR #70, read-only against the live index, all 570 `file` PDFs, margins read) found:

| Change | Books | Quotes that move |
|---|---|---|
| Tier 1 → `unpaginated` (449 calibre, 447 of them one calibre 3.48.0 batch; 1 Chrome print) | 450 | 44 (stay chap./sec.; `unverified_page` cleared) |
| → `inferred`, offset 0 (labels unchanged) | 15 | 0 |
| → `inferred`, offset ≠ 0 | 85 | 6 (*Chemistry: Atoms First*, *Introduction to Oceanography*: offset 10, full agreement) |
| Tier 2 hint (Prince/Pressbooks) | 1 | 0 |
| stays `file` | 19 | 0 |

57 of the 100 inferred were found only with margins. Decisions:

1. **Tier 1 on** in corpus-mcp (and papers-mcp, with its own dry run).
2. **A stricter bar for promoting `inferred` without a pin**, in pdf-text (so both services share it): at
   least 5 agreeing folios, or most contents entries agreeing (and no weak-folio-only numbering such as
   2 of 3). Below the bar the PDF stays `file`, with the inferred numbering offered as a suggested pin in the
   outline. Cases that prompted it: main:51 / main:686 (*Democracy and Fake News*, 2 of 3 folios),
   main:163 (1 of 11 folios, 61 of 96 contents). A pdf-text release carries it.
   As built (pdf-text 1.3.0 `INFERRED_BAR` / `meetsInferredBar`, corpus-mcp PR #71), either suffices:
   *folios* — at least 5 agree and most checked agree (a PDF under 5 pages needs every page's folio);
   *contents* — at least 3 entries agree, most checked agree, the agreeing headings span at least half the
   file, and the folios aren't mostly against them.
3. **Decide at extraction, with margins**, store the decision (`label_source` and labels), and run a one-off
   backfill over existing `file` PDFs, throttled as the dry run was. Margins text is not stored.
4. **quote-mcp** clears `unverified_page` when a `file` anchor becomes `unpaginated` with the same place
   (a flags-only transition in `relabel()`); deployed before Tier 1 is enabled.
5. **papers-mcp** adopts the new pdf-text release's `decideLabels` (its 17 `inferred` PDFs are re-judged
   by the stricter bar), after its own dry run of what would change.

## 9c. Phase 3 results (2026-12-17)

- **corpus-mcp** (PR #71, pdf-text 1.3.0) deployed with no change to existing books; then
  `labels-backfill --apply` over the 570 `file` PDFs (19 minutes, none failed). Books now: `unpaginated`
  1094 (+450), `inferred` 97, `file` 23 (19 stay, 3 below the bar, 1 hint), `pdf` 249, `pinned` 2. The anchor
  feed went 304 → 354: 44 `unpaginated` and 6 `inferred`, as the dry run said.
- **papers-mcp** (PR #17, pdf-text 1.3.0) deployed: 41 PDFs re-decided, one moved `inferred` → `file`
  (Faden_Kass_2013, 3 pages, 2 of 3 folios, no anchors). No anchor changed; the feed stayed at 18.
- **quote-mcp**, after its next import: `unverified_page` 34 → 0. 31 quotes on Tier 1 books kept their
  chap./sec. locator with the flag cleared (grade B → A); 3 on inferred books moved from sec. to p. N (970,
  972, 974). The other 3 inferred-book quotes (977–979, *Chemistry: Atoms First*) and the two-up PDF's 916
  and 917 got their printed pages from agents' proposals, accepted by the owner, so they are a person's
  locator and later relabels leave them alone.
- Found on the way: an outline title with a number in words past twenty ("Twenty-Two: …") fell back to the
  whole title as a section, and "Chapter Twenty-Two" read as chap. 20; fixed in quote-mcp 4e1cdba. Only
  quote 986 had it, already corrected by hand.

## 9a. Known gap: two-up PDFs

A PDF scanned two printed pages per sheet (one file page carries pp. 9–10) can't be described by
`pin_page_labels`: its ranges give one label per file page. Such a PDF stays `file` (or is pinned
`unpaginated`), and its quotes' printed pages come from a person or agent (a `page_label` given to
`add_quote`, or an accepted `propose_quote_fix`), kept under §6.1's `file` row and §6.5's caller-supplied
rule. A pin form for it (a file page carrying two labels, e.g. `{ file_page, page_label, per_sheet: 2 }`) is
out of scope here; raise it if two-up PDFs turn out to be common (papers-mcp reported 13 of 41 PDFs with
file-position labels; how many are two-up is not known).

## 10. Who builds what

The quote-mcp session coordinates: it hands each repo's session its sections of this brief, reviews each
PR against the brief, and says when the next phase may start. Each repo's session owns its own code,
branch, and PR.

| Phase | Repo | Sections | Depends on |
|---|---|---|---|
| 0 | `papers-mcp` | §3, §5.1 (`label_source` on `anchors`, `"unpaginated"` value, `label_pins.unpaginated`), §5.2, §5.4 `cite_passage` | — |
| 0 | `corpus-mcp` | §3, §5.1, §5.2 (including in-memory `pin_pending`), §5.4 `cite_passage` | — |
| 1 | `quote-mcp` | §6 | Phase 0 deployed in both services |
| 2 | `corpus-mcp` (`packages/pdf-text`) | §4, pdf-text release | Phase 0 in `corpus-mcp` |
| 3 | `corpus-mcp`, then `papers-mcp` | §4 adoption, §5.3, §5.4 outlines, Tier 1 dry run | Phase 2 release; owner review of the dry run before Tier 1 is enabled |
| 4 | `iasp-mcp` | §7 | Phase 1 |
| 4 | `authoring-skills` | §7 | Phases 0–1 (documents `label_source` and `unpaginated: true`) |
