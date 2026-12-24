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
| `concept` | A concept by label, alternative label, slug, or `scheme:slug`. A bare name two schemes have means `human-work`'s. Narrower concepts are included unless `narrower` is `false`. |
| `set` | A concept set's slug (see [Concepts](concepts.md)): only quotes tagged with one of its concepts. |
| `tag` | An exact tag, including tags that aren't concepts. |
| `author` | Part of an author's name, a chapter author, or an attribution. |
| `work` | Part of a work's title, its Zotero item key, or its citekey. |
| `flag` | One of the import's flags, such as `no_locator` or `ocr_suspect` (see [Importing](importing.md#flags)). |
| `status` | `transcribed`, `verified`, `unparsed`, or `any`. By default everything but `unparsed`. |
| `kind` | `quote`, `note`, or `any` (the default). |
| `limit`, `offset` | Up to 100 a page; 20 by default. |

Each result has its kind, text (a note's words are in `note`), work, locator, tags, and flags.

## cite_quote

Returns the quote, a CSL JSON item for its work, the locator, the Better BibTeX citekey, and a Pandoc
citation such as `[@roberts1993victory, p. 44]`. A quote from a source with no printed pages (an EPUB or
MOBI, a PDF converted from one, or one pinned `unpaginated: true`) is located by its place in the outline, from
corpus-mcp's or papers-mcp's section path: `chap. 7` for a numbered chapter, `sec. 7.2` for a numbered section,
or `sec. Introduction` for the deepest title when none is numbered (written `{sec. Introduction}` for Pandoc).
One with no outline either is cited by the work alone, flagged `unpaginated`. A file position (`file_page`) is
never cited as a page. Quotes saved before section locators keep their `chap. …` locators. See
[the unpaginated-locators brief](dev-briefs/unpaginated-locators.md).

A work not in Zotero yet is cited from what it came from. For a Calibre book that add_quote checked the words
against, that's the citekey corpus-mcp has for the book (Calibre's, one pinned there, or a matched Zotero
item's), or else the one corpus-mcp proposes; `csl` is built from the Calibre metadata, and the warning says
which key it is and that the work isn't filed yet. The import refreshes corpus-mcp's record of these books
from its books feed. Only a work imported from the old site is cited from that site's record. `item_type` is the stored Zotero type. CSL `type` is Zotero's type for that
item, so a journal article is an article and a podcast is a broadcast. An item type Zotero does not map is
a document. `warnings` says what to check first: no page, a page from a PDF whose numbering isn't pinned
(`unverified_page`) or that disagrees with the source's numbering (`page_disagrees`), possible OCR errors, a work
not yet filed in Zotero. When a work has several editions in Zotero, `editions` lists each one's citekey;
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
  (`propose_quote_fix`, which can add only a bracketed clarification to a verified quote).
- The answer is `add_quote`'s, with `extended: <number>`. A retry with the same `request_id` returns the quote.

`add_quote` takes words as already saved only when all of them are: a longer passage that begins as a saved quote does
is saved as a quote of its own, with a warning naming the other.

A person moves either end of any verified quote, to lengthen or trim it, in a Reader: see
[Moving a quote's ends](admin-ui.md#moving-a-quotes-ends). No tool does that.

## A quote that reads alone

A saved quote outlives the piece it was saved for, so it has to say what the author says without the page around it. A
quote can start and end at sentence boundaries and still fail that: "It involves recognizing how alienation…" doesn't
say what "It" is, the next sentence may take the claim back, or the author may be stating a view in order to reject it.
Only a reader can tell, so the agent that chooses the quote judges it, and the tools help at two points:

- **Choosing.** `add_quote`'s description gives the standard: the shortest unbroken run the author would recognize as
  their own view if it were read alone. The comment says what the passage does in the author's argument, and why it
  bears on what it's cited for.
- **Saving.** A verified save, a lengthening, or a quote already saved by an agent answers with `context`: `before` and `after`, the two sentences on each
  side of the quote in the book or paper (null where there's nothing), and `ask`, which puts the question again. If the
  quote needs them, the agent lengthens it with `extends`. `context` is left out when the pages can't be read in a few
  seconds, or no longer have the quote's words where its anchor says; the quote is saved either way. It's left out too
  for a quote a person saved, edited, or promoted, which has been judged, and which an agent can't lengthen. A person
  saving from a reader isn't asked, having the page in front of them.

Where a quote is better explained than lengthened, an agent can propose a bracketed clarification with
`propose_quote_fix` ("It [avoiding this threat] involves…"), which a person accepts. On a verified quote a proposal can
change nothing else: the words are the book's, and none may be left out.

### Quotes saved before

For quotes already in the store, which nobody may have judged this way, the admin has a
[worklist](admin-ui.md#worklists) of those whose first word often points back (*it*, *this*, *they*, *however*, *but*,
and the like). It's a word list, so it's often wrong in both directions: it skips the commonest harmless openings
("It's hard to forgive…", "Those who…"), and sees nothing past the first word. So it only suggests what a person might
look at. Agents aren't shown it, and it holds nothing back from the public site.
