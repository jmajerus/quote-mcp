# The admin pages

The admin pages at `/admin` show everything in the store, including what's private: unparsed quotes,
flags, notes, and history. A quote or note can be edited there, and agents' proposed changes reviewed (below); everything else is read-only. On the LAN they're at
`http://quote-mcp.localdomain:8000/admin`; from outside, at `https://quote-mcp.majerus.us/admin`, behind
Cloudflare Access. They're never part of the public site.

## Overview

`/admin`: a search box (words, or a quote's number, as on [Quotes](#quotes)), counts of quotes, notes,
works, and concepts, when the store was last imported, and the worklists with how many each holds.

**Waiting for quote-mcp.** When holdings-mcp's checks have items that need a person here, a panel above the
counts lists them: what's wrong, the work (linked to its quotes), and what to do, such as restoring a trashed
Zotero item or running `quote-mcp rematch` to match the work to another item. A work's quotes
(`/admin/quotes?work=<id>`) show its own items at the top. Items are dismissed on holdings-mcp's worklist, which
the panel links to (`/admin/holdings-worklist`). The panel is hidden when nothing waits; if holdings-mcp can't be
read, one line says so and the rest of the page is unchanged. holdings-mcp is read at most once a minute
(`HOLDINGS_BASE`). The same items are JSON at `/admin/waiting`, and `?work=<id>` keeps one work's.

## Quotes

`/admin/quotes`: search over quotes and notes, with the same filters as `search_quotes` (see
[MCP tools](tools.md#search_quotes)): words, concept, tag, author, work, status, and kind, and whether the
[public site](#a-quote-or-note) shows the record (**Public site**: **All**, **Public**, or **Private**, as the quote's **Public site** row decides). **Private**
takes in every record the site holds back. Each result's last line lists its concepts, then its other tags, then its flags, and at the far right two badges. **agent**
says a generative agent saved it (its number is G874 rather than #874), and stays when the record is promoted. The other
badge gives the public status in the words papers-mcp's Quotes page and corpus-mcp's Reader use too: **public** (or
**public · promoted** when a person promoted it), or **private ·** with why: **tagged private** (see
[Tagged private](public-site.md#tagged-private)), **saved by an agent**, **part of a sentence** (and no person saved it),
**not yet checked** (its text or anchor just changed, and the next import checks it), **a note: the site doesn't share
notes**, or **couldn't be read** (unparsed). The badge says what the built public site shows; when the store has changed
since, it says what the next build does: **public · leaves at the next build:** with why, or **private · joins at the
next build** (**private · promoted: joins at the next build** after a promotion). A record the site shows with its words
(the `quotes` level) is shaded. At the `catalogue` level the site lists works but no quote's words, so every record
reads **private · the public site shows no quotes' words**, as in the Reader; hover for the store's own reason. With no public site (`QUOTE_PUBLIC=none`) only the reasons and **promoted** show. Hover
over a badge for the whole reason. Promoting can't override the `private` tag, so a tagged record has no **Promote** button. A concept search
includes that concept. **Include** starts with **exact** on. Narrower, broader, related, and opposite
stay off until checked, and **exact** can be turned off so the named concept drops out. Narrower and
broader follow the whole chain. Related and opposite add the concepts one step away. The **Tag** box takes a tag as it's written on the quote (a tag chip
links there too). **Order** lists the newest first (the highest number) by default; **Oldest first**
and **Best match** (for a word search, the closest match first) are the others, and the choice carries across pages. Each result shows its work (with a link that opens the item in Zotero), its
place, its tags (concepts first, as chips; then the tags that aren't concepts, dashed), its flags, and its status badges at the right (described above). When the list is
one work, **Add a quote** opens the [capture page](#capturing-a-quote) on that work. The wording follows the work's type: a journal article, a book, or a work when the type has no ordinary name.

A number alone in the words box, such as `848` or `#848`, with no concept, author, or work, goes straight
to that quote or note. When there's no quote with that number, the page says so and searches for the
number as a word.

## A quote or note

`/admin/quotes/<id>`: the whole record.

- The text, or a note's words. **Add a quote** opens the capture page on this quote's work.
- Its work and place, its tags, and its flags.
- Details: the chapter author, the comment, a source URL, key words marked in the text, words the OCR
  check suspects, and where it came from (the old site, a Zotero note). **Accept** beside an unknown
  word (one the word list doesn't have, such as `experiential`) treats that word as real, on this quote
  and on the others that flag it.
- **Opening**, when the first word may point back to words before the quote ("It", "This", "However"): what to do
  about it, and **Reads on its own**, which takes the quote off the worklist until its opening words change. Otherwise
  **Edit** and add what the word refers to in brackets after it, or quote from earlier. See
  [A quote that reads alone](tools.md#a-quote-that-reads-alone).
- The citation: the Pandoc form, what to check, and the CSL JSON.
- Proposed changes from agents, before and after. **Accept** applies one as your edit, recorded under your Access email
  (`lan` on the LAN); **Reject** leaves the quote as it is. A note, if you give one, goes into the history. When the quote
  has changed since, only **Reject** is offered. The same buttons are on the worklist, and `quote-mcp proposals` does it on
  the server.
- Its history.

## Editing a quote or note

`/admin/quotes/<id>/edit`, from the quote's **Edit** link: its text, page or location (`211`, `211-212`, or
`Kindle loc. 208`), chapter author, comment (a note's words), and concepts, with a line for the history
saying why. The concept control is the same as on capture: a scheme is every concept in it, a set is a
smaller part of that scheme, and a concept in a set stays in the scheme. Add from a set, switch sets to
add from another, or type a name. A name that isn't a concept yet is kept. Removing a concept keeps it
off when the quote is imported again. Saving a change to the words, page, or comment is your edit: it's
recorded in the history under your Access email (`lan` on the LAN), and the quote is marked edited, so
imports leave those alone from then on. Changing only the concepts is recorded too, and does not mark
the quote edited, so a later import can still update its words. The page and chapter-author flags follow
what you set. Saving also checks the suspect words again, so correcting a misspelling clears `ocr_suspect`
once none remain. A word the list doesn't know can be checked as a real word on the same form; that
acceptance is kept, and the next import won't flag it. A quote checked against its Calibre book keeps the book's words, and you add your own marks to them:

- `[brackets]` for anything you insert: a clarification (`he [Smith]`), `[sic]` after a misprint, or
  `[emphasis added]`;
- `*asterisks*` around words you italicise, shown in italics here and on the public site, and as Markdown
  emphasis in a citation;
- `> ` at the start of each line of a block quotation inside the quote (a source quoting someone else), shown indented
  here and on the public site, and as a Markdown block quotation in a citation;
- `…` (or `...`, `[…]`) where words are left out;
- spacing and line breaks, such as joining lines an EPUB broke mid-sentence.

Taking out the brackets, asterisks, and `> ` marks has to leave the book's words, in order, with any omitted ones where
the ellipses are, so a changed or replaced word (`[Smith]` in place of `he`) is refused. The check is
against the passage as the book has it, so words you left out can be put back later. If the quote changed after you opened the form, the save is refused and the form shows it as it
is now. A form posted from anywhere but these pages is refused.

### Moving a quote's ends

To lengthen a verified quote, or trim it, move its ends in corpus-mcp's or papers-mcp's Reader: click the highlight,
choose **Adjust**, drag the handle at either end (or use the arrow keys), and save. The new words are checked against
the book or paper. The quote keeps its number, tags, comment, and promotion; its page follows, unless you had set
another; and its history keeps the words it had, under `adjusted`. It works on any verified quote, whoever saved it, and
marks the quote edited, so agents no longer lengthen it.

A quote with your own marks (brackets, emphasis, an ellipsis) can't be adjusted, because moving its ends would lose
them: take them out first, then put them back. Trimming can affect a piece that already quotes the words you cut: it
keeps its text, but a check of its quotes no longer finds those words. Nothing here tracks which pieces cite a quote.

## Capturing a quote

`/admin/capture`: new quotes, spoken or marked on a scanned page. Choose the work first, by title, author,
citekey, or ISBN. A barcode reader can type a print book's ISBN into **Look up**. The record that comes
back (title, authors, year, publisher, and a cover when there is one) is shown for comparison with the
book in hand. **Accept** files it in Zotero and opens the quote editor. **Reject** files nothing. An ISBN
already in Zotero opens that book instead of filing a second copy. A work already quoted is a link. A work
in Zotero that has no quotes yet is listed too; choosing it brings that work in, and the quote editor opens
on it. The page names the work by its type: a journal article, a book, or a work when that type has no
ordinary name. **Check Zotero** looks again for a work filed since the last import. The work stays chosen, and every
quote saved on the page is attached to it.

With the work chosen, two ways fill the same editor. **Record** speaks one quote into a microphone (a USB
microphone appears under its own name; the browser asks once for permission) and **Stop** transcribes it
into the quote box. Chrome only offers a microphone on a secure page, so on the LAN open
`https://quote-mcp.localdomain:8443` (the certificate is the server's own; the browser asks once). The
`http://` page names that address instead of listing microphones. **Scan a page** takes a photo or a one-page PDF; the printed page number, when the
header or footer is only that number, fills the page field, and the page's text sits beside the picture.
Mark the passage in that text and it becomes the quote. Either way, correct the wording, set the page
(`40` or `211-212`) and one or more concepts, and **Approve**. The scheme lists its whole vocabulary. A concept set lists a smaller part of it, and a concept in a set stays in the scheme too. Switch spaces to add from another. A name that isn't a concept yet can be typed, and is kept. Approving
keeps the work and clears the quote, ready for the next one. The quote is `transcribed`: a draft, not
checked against a Calibre text. A tag that isn't a concept yet is kept, and shows on the unresolved-tags
worklist. The recording and the page image are not stored.

A recording is transcribed on the server. With `QUOTE_WHISPER_URL` set, that is the faster-whisper server
on the LAN (`whisper.localdomain`); the recording is sent there and is not stored. Home Assistant
(`QUOTE_HA_URL` and `QUOTE_HA_TOKEN`) is the next choice, then PocketSphinx's US English model. `QUOTE_TRANSCRIBE`
names a local command instead. A page is read by Tesseract, or by `QUOTE_OCR` (see
[Operations](operations.md#settings)). The quote can also be typed into the box.

## Concepts

`/admin/concepts`: every concept with its quote count and definition, and a box to find one.
`/admin/concepts/<slug>`: one concept, its alternative labels, its broader, narrower, related, and
opposite concepts, its WordNet synset (its words, part of speech, definition, and broader synsets, linked to
that meaning in Open English WordNet; see [wordnet.md](wordnet.md)), and its quotes, narrower concepts included.

`/admin/schemes`: the vocabularies in terminology-mcp, with how each followed one is doing and a button to follow or stop
following the others (see [Following another scheme](concepts.md#following-another-scheme)).

## Worklists

`/admin/worklists`: what needs a person, each list a page of its own.

| List | What's on it |
|---|---|
| Unparsed quotes to split | Notes the import couldn't split into quotes with confidence (grade C) |
| Works with several Zotero editions | Works whose edition has to be picked by hand |
| Works not in Zotero yet | Works to file in Zotero |
| Tags that aren't concepts | Tags no concept matches. Check the ones that should be concepts, choose a scheme if more than one is followed, and press **Make concepts**: terminology-mcp adds each as provisional, and its quotes are linked to it. Labels such as `project:on-curiosity`, whose prefix isn't a scheme, aren't listed, nor is `private` |
| No page or location, possible OCR errors, unbalanced quotation marks, commentary mixed in, chapter authors to check, Kindle locations, concepts only in the title attribute, compound tags | Quotes by flag (see [Importing](importing.md#flags)) |
| Quotes opening with a word that points back | Quotes whose first word may need the sentence before it, until a person marks one **Reads on its own** or adds a bracketed clarification. A word list's guess, for quotes already in the store; agents don't see it |
