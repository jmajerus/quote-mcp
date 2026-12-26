# Concepts, collections, and concept sets

## Concept schemes

Concepts belong to named schemes. `human-work` (the human side of work) is the old site's vocabulary: 221
concepts with definitions, alternative labels, WordNet links ([synsets](wordnet.md)), and broader, narrower, related, and opposite
relations. A quote's concepts come from its tags. Searching by a concept includes its narrower concepts
unless asked not to. The quotes page starts with the concept named, and narrower, broader, related,
and opposite stay off until checked.

terminology-mcp holds the scheme: it's where concepts are added, renamed, merged, and retired, and the store
follows its changelog ([dev-brief](dev-briefs/human-work-from-terminology-mcp.md)). A quote's tags never change;
a merged concept's tags are re-pointed to the concept that replaced it, with history. A concept retired later
drops out of search, the maps, and the public site, and an old slug keeps resolving after a slug change. A tag
that isn't a concept is made one from its [worklist](admin-ui.md#worklists), which proposes it to terminology-mcp with the quote as evidence.

### Following another scheme

The store follows `human-work`, and any scheme added at `/admin/schemes` (linked from the admin home and the
Concepts page). That page offers only vocabularies of ideas, the kind a quote is tagged with: the concept graphs in
terminology-mcp. Classifications and markup vocabularies, such as IASP, aren't listed.

1. If the scheme isn't on the page, set its slugs to be unique across the scheme in terminology-mcp, as the store's
   are.
2. Press **Follow**. Its concepts and sets arrive in a few seconds, and it's a collection on the public site from
   then on. If they can't be brought, nothing changes and the page says why.
3. Give its collection an introduction, if its label and description aren't enough (see [Collections](#collections)).

**Stop following** leaves the scheme's concepts and quotes' tags as they are, without further updates. Following it
again carries on from where it stopped. The added schemes are kept in the store, so a restart or a deploy doesn't
lose them. `QUOTE_TERMS_SCHEMES` sets the ones that are always followed, which the page can't stop.

Each scheme has its own cursor, so a change held in one doesn't stop the others. The page and `/health` show how
each is doing.

Two schemes can have a concept of the same name. A bare name, in a tag, a search, or a link, then means
`human-work`'s, including by an alternative label, so following another scheme never changes what a tag means.
The other scheme's concept is written `scheme:name`, such as `peace-studies:conflict`; the capture and edit pages
write it that way when they need to. Concepts and sets outside `human-work` always have `scheme:slug` in their
links.

## Collections

To readers of the public site, each scheme is a *collection*: the human side of work is one, and quotes from
books in another field would go in another, each a scheme with its own concepts. A collection's concepts
decide what's in it, so a work quoted in two collections is in both.

Each collection has a page at `/collections/<scheme>`, introduced by `vocab/collections/<scheme>.md` (a
`# Title` line, then paragraphs; see [human-work.md](../vocab/collections/human-work.md)), or by the scheme's
label and description when there's no file. With one collection the front page shows it inline; with several,
a card for each, in the order they were added, and the Concepts page has a section for each. "Collection" is the readers' word only: in the code and the store it's a scheme.

## Concept sets

A concept set names a part of one scheme, for a map, a theme, or search. terminology-mcp is their master: make
and change them on its `/sets` page, and quote-mcp's subscriber keeps a copy in the store, within a minute.
[vocab/sets.json](../vocab/sets.json) is used only while the store has no sets, and goes once they've moved.
Search and `list_concepts` take a set (`set`), the public site has a page per set (as "starting points"), and
the API serves each one in the graph's shape for the maps.

A set lists its `concepts`, or gives a recipe worked out on each request, so a concept added later joins the
sets that reach it:

| Field | What it adds |
|---|---|
| `concepts` | These concepts. |
| `around`, with `depth` (default 1) and `types` | These concepts and their neighbours, `depth` steps out along relations of `types` (`broader`, `narrower`, `related`, `opposite`; all by default). In terminology-mcp each concept has its own depth and types. |
| `narrower` | Everything narrower than these, at any depth, without these themselves (add them to `concepts` to keep them). |
| `exclude` | Minus these, applied last. |

A set in terminology-mcp can instead list its members: concepts or other sets, in order if it's ordered. A concept
the scheme doesn't have, or one retired, is left out and listed as `missing`. `list_sets` and the server's
`/api/sets` also say how many quotes a set's concepts have.

They combine:

```json
{ "slug": "despair", "scheme": "human-work", "label": "Despair and its neighbours",
  "description": "…", "around": ["despair"], "depth": 1, "types": ["related", "opposite"], "exclude": ["pain"] }
```

Check the file with `npm run quotes -- sets`: it lists each set as the store has it now, and fails if one names
a concept its scheme doesn't have. A malformed file stops the server starting, so a deploy rolls back; a slug
the scheme doesn't have is left out and shown as `missing`.

A set's `types` decide only which concepts are in it. quote-atlas's export keeps its own filter for which links
it draws (related only, by default), so `around` with all types takes in more concepts than its `--around`
does.
