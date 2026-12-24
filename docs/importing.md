# Importing quotes and notes

Where quote-mcp's records come from, and how they're read. The design, and what the survey of the sources
found, are in [PLAN.md](../PLAN.md) (its Survey, Import, and Notes sections).

`npm run import` syncs the Zotero mirror and imports quote notes. It's safe to run again: an unchanged note changes
nothing, and a quote edited in quote-mcp, or checked against its Calibre book, is left alone. On the server a timer runs
it every 30 minutes, and `add_quote` brings the Zotero mirror up to date on the spot for a book filed since then.

To run it now, press **Import now** on the admin home, or send `POST /api/import` from the LAN, which answers when it's
done with `ok`, `at`, and `output` (500 when it failed). One import runs at a time: another waits for it, whichever way it
was started.

Two things don't wait for an import. A tag saved before its concept existed is linked by the pass that brings the
concept, within a minute. A quote saved, edited, or promoted through the server rebuilds the public snapshot.

## Sources

- **The old site**, once: the defunct workcreatively.org Drupal site gave the first concepts, works, and quotes, in a
  one-time import. Its code is gone from this build; its records keep their `drupal` and `drupal-quote` origins.
- **Zotero notes** in `QUOTE_ZOTERO_LIBRARY`, and in any libraries in `QUOTE_ZOTERO_SOURCES`. The mirror syncs
  by Zotero's library version, so only what changed is fetched, and each note's HTML is kept, so a parser
  change re-runs without fetching again. A quote already in the store gains the Zotero note as a second origin
  and its tags.
- Zotero notes are never changed.

## The pattern quotes are typed to

A quote is the words between one opening and one closing double mark. Quotations inside them are in single marks, or sometimes
double ones, which are content so long as they pair. A concept belongs to its span, and covers every quote in it: grouping by concept was the convention, so a span
can hold several quotes, with or without pages. A page in parentheses ends a quote, and belongs to that quote alone. With no closing mark before it, the page
stands in for the mark, and the record is flagged `unbalanced_quotes`. Words before the
opening mark, or after the page, are a comment.

A note off the pattern is a typing slip or damage, so it isn't guessed at. It keeps its words, marks included, and is flagged
for a person: `unbalanced_quotes` for a missing mark or inner double marks that don't pair, `no_marks` for none. One that may hold
several quotes it can't divide (two quotes and no page, or a page inside a quote) is grade C.

When a note that made several quotes later holds fewer passages, the quotes no longer in it aren't deleted: each is flagged
`passage_gone`, with a history entry, for a person to decide.

`quote-mcp audit` compares every typed quote with the raw it came from, by kind of problem, and changes nothing; `--kind` lists
one kind, and `--id <n>` shows the raw, the record, and what the parser reads now, side by side. Parsing applies when a note is
imported or changes, so a record already in the store stays as it is until it's repaired. `quote-mcp repair` does that from
the stored raw, and needs no source: `--dry-run` shows each record before and after, and saves nothing. It applies only clean readings.
A record off the pattern, edited by a person, or verified against a book isn't touched, only listed; `--id <n>` applies the
reading to one record you've decided on, unless it's edited or verified. A record holding several passages keeps its id for the
first, and each other becomes a new quote with the same work, tags, and history, and a `split` origin naming the original. A passage that
already has a quote keeps it and gains the span's concepts. A concept or page that belongs to another span's passage comes off, unless a
person added it.
Every change gets a history entry. Quotes saved by `add_quote` or the
capture form have their own structure, and aren't checked.

## Forms the parser reads

1. The old site's quote span (`span.quote`, its `title` giving concepts), including a list after it.
2. The same span written as escaped text, decoded once.
3. A `<blockquote>`, with an optional locator in the paragraph after it.
4. A note that starts and ends with a quotation mark, with an optional locator: what you get by typing a
   quote into a Zotero note.

A trailing locator is read as a page (`p. 40`), a range (`pp. 12-14`), roman numerals, or a Kindle location,
with an optional chapter author after a comma or semicolon. Catalog notes (contents lists and the like) and
empty notes are skipped and counted.

## Grades

| Grade | Meaning | What happens |
|---|---|---|
| A | A recognised form, balanced quotation marks, no flags but a missing locator | Imported and searchable |
| B | Extracted with flags | Imported and searchable; the flags feed the worklists |
| C | Not parsed with confidence | Imported as `unparsed`, out of search until a person splits it |

## Flags

`no_locator`, `kindle_locator`, `chapter_author`, `ocr_suspect`, `unbalanced_quotes`, `list_quote`,
`title_tag_only` (a `title` term missing from the note's tags), `compound_tag`, `commentary_mixed`, and `long`
(over 2,000 characters). Each has a worklist (see [the admin pages](admin-ui.md#worklists)).

The OCR check (`ocr_suspect`) flags words that aren't in the word list and that look like OCR confusions:
`rn` for `m`, `li` for `h`, capitals or punctuation inside a word, repeated words. The list is
`QUOTE_DICTIONARY`, words accepted on a quote's page, and the label and alternative labels of each concept
still in the vocabulary. A label of several words stays a phrase, so only a one-word label counts. A word
one confusion away from a listed word, including a concept's label, is suggested. A word accepted on a
quote's page is kept as real, so a later import doesn't flag it. An edited quote is left alone by the
import, and saving the edit checks its words again.

## Works

Each quote cites a work. Works are matched from the store with `rematch`; the timer's import moves only the one kind described
under [A Calibre book filed later](#a-calibre-book-filed-later).

A work matches a primary-library item by its short title: case, accents, punctuation, HTML escapes, a leading article, `&`
against "and", a trailing article ("One Who Is Not Busy, The"), any subtitle, and a parenthetical at the end ("(Signet Classics)") don't count. When several items have that title, they're narrowed by a shared author surname,
then by the full title, then by year. One left is the match. Several is `ambiguous` (cite_quote lists each edition), and none
is `unmatched`, cited from its own details.

A match stands while its Zotero item does: editing the item's title, or filing another edition, doesn't move its quotes.

Each import brings a matched work's title, authors, and year up to date with its Zotero item, and an unfiled Calibre
book's with corpus-mcp's record of it, so a correction there reaches its quotes. It prints a line for each work it
changes. A work from the old site that isn't in Zotero keeps the old site's record.

When duplicates are merged in Zotero, the item kept records the ones it replaced (`dc:replaces`). Each import, and `rematch`,
moves a work whose item was merged away to the item kept, whichever of the duplicates that was, following later merges to an
item that's still there. A work a re-imported note has already emptied is folded in too, so its old id names the work kept. Each quote keeps its id and gains a `work_matched` history entry ("Zotero merged X into Y"), and the
import prints a line for each work it moves. When the item was deleted rather than merged, `rematch` matches the work afresh. A merge also moves the item's notes, so the next import
can take a quote to the surviving work by itself: it records the move, and a work left empty resolves to where its quotes went. A move keeps each quote's id and history, and the
work's old id still resolves.

To match works again, after filing or merging items in Zotero:

    quote-mcp rematch --dry-run     # lists what would move, and saves nothing
    quote-mcp rematch

It brings each library's mirror up to date, except in a dry run, follows merges as above, then checks each work that isn't
matched and each whose item has gone. A move adds a `work_matched` history entry per quote. It also lists each match whose item shares no author
with the work, or has none, since it may be another book. A work made by `add_quote` is matched this way too.

### A Calibre book filed later

`add_quote` makes an `unmatched` work for a Calibre book that isn't in Zotero, found again by the book's Calibre UUID. Once
the book is filed and its citekey pinned, corpus-mcp matches it to the Zotero item and names that item with the book. From then
on the earlier work is folded into the Zotero item's work, so one book's quotes stay on one work and cite_quote cites them from
Zotero. The fold happens at the first of:

- a `POST /api/refresh` to quote-mcp (LAN only), which a service that just filed the book sends: it brings the Zotero mirror
  up to date, reads corpus-mcp's, papers-mcp's, and readings-mcp's feeds, folds what's filed, and answers with the works
  it `folded` and any `errors`;
- the next `add_quote` for the book, which saves its quote to the Zotero item's work and moves the earlier quotes with it;
- the next import, which reads corpus-mcp's books feed and folds every such work whose Zotero item the mirror has. An item the
  mirror hasn't synced yet waits for the import after.

As with `rematch`, each quote keeps its id and gains a `work_matched` history entry, and the old work's id still resolves:
`quote:<old id>` (holdings-mcp's key, or a draft's provenance) names the Zotero item's work. The import prints a line for each
work it folds.

## Margin notes

A note is a record of your own words at a place in a work, beside the quotes from it. To add one, write it as
a Zotero note on the book and tag it `margin` (any case). End it with `(p. 51)` to give a page. The next
import picks it up: within 30 minutes on the server, or now with **Import now** (see the top of this page).

Its words are read for concepts:

1. Split on commas, semicolons, and line breaks: if every piece is a concept (by label, alternative label, or
   slug), the note is just tags.
2. If every piece is short (up to four words, with no sentence punctuation or dash), it's still tags; pieces
   that aren't concepts go to the "tags that aren't concepts" worklist.
3. Otherwise it's prose. Leading pieces that are concepts become tags ("mobbing, false self — compare
   Goffman" gives two tags and the prose after the dash).
4. `.mobbing` or `.false-self` anywhere in a note is always a tag.

The note's other Zotero tags are kept as tags. A note tagged `private` stays off the public site, even when notes
are shared (see [Tagged private](public-site.md#tagged-private)). An import adds tags but never removes them, so taking
`private` off in Zotero doesn't make the note public; take it off on the admin edit page.

## The store

The store is a SQLite file (`QUOTE_DB`). `npm run quotes -- migrate` brings it up to the build's schema; a
deploy runs it before restarting the server, which opens the store read-only. `npm run quotes -- stats` gives
counts by status, origin, work match, and scheme; `export` writes everything as JSON; `backup` makes a SQLite
backup (nightly on the server, keeping 14).
