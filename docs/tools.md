# MCP tools

quote-mcp's tools, at `/mcp` (Streamable HTTP, stateless) and over stdio (`npm run quotes -- stdio`). All are
read-only for now: nothing an agent does changes the store. Editing comes with phase 2's repair tools (see
[PLAN.md](../PLAN.md)).

| Tool | Title | What it does |
|---|---|---|
| `search_quotes` | Search quotes | Searches quotes and notes by words, concept, tag, author, work, flag, status, kind, or concept set |
| `get_quote` | Get a quote | One record in full: text, locator, work, tags, comment, suspect words, origins, [provenance](provenance.md), whether the public site shows it (`public`, see [the public site](public-site.md#chosen-by-a-person)), history |
| `cite_quote` | Cite a quote | A CSL JSON item for the work, the locator, the citekey, and a Pandoc citation |
| `list_concepts` | List concepts | The concepts, with definitions, alternative labels, and quote counts |
| `get_concept` | Get a concept | One concept, its relations, its WordNet link and [synset](wordnet.md), and its quote counts |
| `list_sets` | List concept sets | The named concept sets, with how many concepts each has |
| `worklist` | Quote worklist | What needs a person: unparsed quotes, unmatched works, tags that aren't concepts, flags |

`worklist` was `quote_worklist` before 2026-11-13. The Authoring portal prefixes each server's tools, and
the old name showed there as `quote_quote_worklist`; it's now `quote_worklist`, as `holdings_status` and
`corpus_status` are.

Each quote in `search_quotes` results also carries `generative`: `true` when a generative agent saved it, `false`
when a person did, `null` when nothing says. It also carries `label`, the number as shown: `G874` for an
agent's quote, `#827` otherwise ([provenance stamps](provenance.md)).

## The typical flow

`search_quotes` (by words, a concept, an author, or a work) → `get_quote` for the whole record →
`cite_quote` for the citation.

## search_quotes

Every argument is optional, and they combine.

| Argument | What it does |
|---|---|
| `query` | Words or `"quoted phrases"`, looked for in what a quote says and its comment, not its tags. Words are ANDed; a trailing `*` matches the start of a word. Results are ranked, with matches in `«»` in the snippet. |
| `concept` | A concept by label, alternative label, slug, or `scheme:slug`. Narrower concepts are included unless `narrower` is `false`. |
| `set` | A concept set's slug (see [Concepts](concepts.md)): only quotes tagged with one of its concepts. |
| `tag` | An exact tag, including tags that aren't concepts. |
| `author` | Part of an author's name, a chapter author, or an attribution. |
| `work` | Part of a work's title, its Zotero item key, or its citekey. |
| `flag` | One of the import's flags, such as `no_locator` or `ocr_suspect` (see [Importing](importing.md#flags)), or `refers_back` (see [A quote that opens by pointing back](#a-quote-that-opens-by-pointing-back)). |
| `status` | `transcribed`, `verified`, `unparsed`, or `any`. By default everything but `unparsed`. |
| `kind` | `quote`, `note`, or `any` (the default). |
| `limit`, `offset` | Up to 100 a page; 20 by default. |

Each result has its kind, text (a note's words are in `note`), work, locator, tags, and flags.

## cite_quote

Returns the quote, a CSL JSON item for its work, the locator, the Better BibTeX citekey, and a Pandoc
citation such as `[@roberts1993victory, p. 44]`. A quote from an EPUB, which has no pages, is located by
chapter: `chap. 7.2`, the number of the deepest numbered title in corpus-mcp's section path, or the section's
title when none is numbered (written `{chap. Introduction}` for Pandoc).

A work not in Zotero yet is cited from what it came from. For a Calibre book that add_quote checked the words
against, that's the citekey corpus-mcp has for the book (Calibre's, one pinned there, or a matched Zotero
item's), or else the one corpus-mcp proposes; `csl` is built from the Calibre metadata, and the warning says
which key it is and that the work isn't filed yet. The import refreshes corpus-mcp's record of these books
from its books feed. Only a work imported from the old site is cited from that site's record. `item_type` is the stored Zotero type. CSL `type` is Zotero's type for that
item, so a journal article is an article and a podcast is a broadcast. An item type Zotero does not map is
a document. `warnings` says what to check first: no page, possible OCR errors, a first word that may point back to
words before the quote, a work not yet filed in Zotero. When a work has several editions in Zotero, `editions` lists each one's citekey;
cite the edition the page number belongs to. On a note, it gives the work and the place, and says there's
no quotation to cite.

## Notes beside quotes

A note is your own words at a place in a work, with no quoted text: its words are in `note`. Search finds
notes and quotes together unless `kind` is given. See [Importing](importing.md#margin-notes) for how notes
get in.

## Lengthening a saved quote (add_quote's extends)

A quote outlives the piece it was saved for, so an agent saves the complete thought a cited sentence belongs to, and
the piece quotes a run of it. When an agent saved a fragment earlier, `add_quote` with `extends: <its number>` and the
longer text lengthens that quote in place, instead of saving a second copy beside it:

- The longer text is checked against the book or paper as any `add_quote` is. The saved quote's words must be a run
  of it, whole words, in the same work and the same service (corpus-mcp or papers-mcp).
- The quote keeps its number, tags, comment (unless a new `comment` is given), and history; it takes the new text,
  place, and anchor, and its history gains an `extended` entry with the old and new words. A draft citing the number
  can quote the old words as a run of the new.
- Only a verified quote an agent saved, that no person has edited or promoted, can be lengthened. For any other the
  error is `not-extendable` and nothing changes: a person's quote, or one a person approved, changes only by their hand
  (`propose_quote_fix`, which can add only marks to a verified quote's words).
- The answer is `add_quote`'s, with `extended: <number>`. A retry with the same `request_id` returns the quote.

## A quote that opens by pointing back

A quote can start and end at sentence boundaries and still lean on the sentence before it: "It involves recognizing
how alienation…" doesn't say what "It" is. When a quote's first word is one that usually points back (a pronoun or
demonstrative such as *it*, *this*, *they*, *such*, or a linking word such as *however*, *thus*, *but*), quote-mcp
says so, and does the looking for the agent:

- `add_quote`'s answer adds `refers_back`: `{ word, before }`, where `before` is the last two sentences before the
  quote in the book or paper (read from corpus-mcp's or papers-mcp's pages; null when they can't be read), and a
  warning that says what to do. If a reader needs what the word refers to, lengthen the quote to start earlier
  (`extends`), or propose a bracketed clarification after the word with `propose_quote_fix`:
  "It [avoiding this threat] involves…". The brackets are the writer's own marks, so a verified quote keeps the book's
  words. If the quote reads well on its own, there's nothing to do: nothing is refused, and many such openings are
  fine ("It is a little after midnight."). An "it" that stands for the clause after it ("It's hard to forgive…",
  "It turns out that…") and the head of a relative clause ("Those who…") aren't flagged.
- The quote carries the flag `refers_back` in search results, `get_quote`, and `cite_quote`, whose warning reminds a
  writer citing it to say in their own sentence what the word refers to.
- The check isn't a hold: the public site doesn't take it into account. A person reviews the quotes on the
  `refers_back` worklist, and marks one **Reads on its own** on its admin page, or adds the clarification. Either
  takes it off the list. A quote whose opening words change is checked again.

