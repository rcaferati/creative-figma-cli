# Focused inspection and verified sources

[First session](first-session.md) · [Read sessions](local.md) · [Drawing](explore.md) · [Recovery](recovery.md)

Suppose you want the heading from one direction and the grid from another. Find both layers in the saved reviews, then take one fresh observation of both in the same file. A recipe can use their values in any composition. Source layers stay protected.

## Find the right layer offline

Run these against the private home that contains the reviews. Substitute actual operation IDs. No editor or active pairing is needed.

```sh
creative-figma focus --operation "$FIRST"
creative-figma focus --operation "$FIRST" --name "Title"
creative-figma focus --operation "$FIRST" --frame "$COVER" --name "Title"
creative-figma focus --operation "$SECOND" --node "$GRID_ID" --depth 2 --limit 10
creative-figma focus --operation "$REVISION" --changed
```

- The default view lists roots. A selected target includes its ancestor IDs, geometry, available text and styling, and a bounded descendant list. On an exploration, inspect `editable` and `blocked` for the current revision rules. A fresh proposal still checks the real target.
- Names match exactly, including case. Multiple matches return `ambiguous: true`, a null target and candidate IDs. Narrow with a frame or an ID. Pagination never turns duplicate names into a unique match.
- A verified revision locates the changed layer. Use `--changed` for the exact before and after values. Obtain a fresh review of the original exploration before proposing another revision. A missing or failed review provides no usable baseline.
- Use `--depth 0` for the target alone or up to 4 levels. Default depth is 1. Lists return 20 items by default. Use `--limit 1` through `--limit 100` and pass `pagination.nextOffset` to `--offset` until it is null.
- The regular `context --operation` command still returns the full list of eligible edit targets. Use `inspect --operation` for lifecycle and recovery guidance.

## Capture a source set

With the IDs in hand, capture the index and sources through the document resident. Use [Desktop pairing](local.md#establish-identity) or the [bound Chrome owner](browser.md#read-and-prepare). This command prepares a proposal and exits before any write.

```sh
creative-figma explore --title "$TITLE" --page "Combined direction" \
  --sources "$TITLE_ID,$GRID_ID" --recipe ./combine.mjs
```

Use one to sixteen distinct node IDs separated by commas. Quote the whole argument, especially for nested instance IDs. Select scene nodes, including nested frames, groups or text. Choose pages only for discovery. This input mode is exclusive with `--blank`, `--from-node` and the explicit receipt mode.

### Discover sources while already paired

For a [persistent reader](local.md#persistent-read-only-sessions), use the first index receipt ID and the session UUID. In Chrome, `creative-figma pair --persistent --title "$TITLE"` returns both directly. The following commands leave the operator's page selected. Substitute IDs from each preceding receipt. A short-lived reader also works without `--session`, subject to its four-read limit.

```sh
creative-figma focus --receipt "$INDEX_ID" --name "Second round"
creative-figma read "$PAGE_ID" --scope children --title "$TITLE" --session "$SESSION"
creative-figma focus --receipt "$CHILDREN_ID" --name "Poster"
creative-figma read "$POSTER_ID" --scope layers --title "$TITLE" --session "$SESSION"
creative-figma focus --receipt "$LAYERS_ID" --name "Grid"
creative-figma read --sources "$TITLE_ID,$GRID_ID" --title "$TITLE" --session "$SESSION"
creative-figma focus --receipt "$SOURCES_ID"
creative-figma focus --receipt "$SOURCES_ID" --frame "$GRID_ID" --depth 1
creative-figma end-reads --session "$SESSION"
creative-figma explore --title "$TITLE" --page "Combined direction" \
  --index "$INDEX_ID" --reference "$SOURCES_ID" --recipe ./combine.mjs
```

Only end a session you control. The index must precede the sources receipt on the same reader. A source set is captured as a unit. Independent earlier layer reads cannot be spliced together. A legacy top-level layers receipt still works for a single current-page reference.

`focus --receipt` checks local file permissions, bytes, hashes and scope. It accepts index, children, layers, render and sources receipts. Use the text read itself for plain copy. An index lists pages and current children. A children read lists the specified page's immediate roots. Use `--frame` to select a particular source root if the set contains overlapping subtrees. Receipts establish the saved state only. They confer no editing permission.

## Use the selected material

A recipe receives the ordered IDs as a frozen array. This example sets the width of a new frame from the grid and typesets the chosen heading. A real brief can add its own layout, imagery and typography.

```js
export async function combine(api, page, options, check) {
  const [headingId, gridId] = api.sourceIds
  const heading = await api.getNodeByIdAsync(headingId)
  const grid = await api.getNodeByIdAsync(gridId)
  check()
  if (heading?.type !== 'TEXT' || !grid || !(grid.width > 0)) throw Error('wrong sources')
  const font = { family: 'Inter', style: 'Regular' }
  await api.loadFontAsync(font)
  check()
  const frame = api.createFrame()
  frame.resize(grid.width, 240)
  const title = api.createText()
  frame.appendChild(title)
  title.name = 'Title'
  title.fontName = font
  title.fontSize = 48
  title.characters = heading.characters
  return [frame]
}
```

The array is empty on a blank start and contains one ID for `--from-node`. In a source set, `plan.sources` is the entire ordered list. The compatibility field `referenceId` is its first entry. Only declared sources receive the set's verification guarantees. Other ID lookups remain possible in trusted recipes. For exact editable copies, add [`--derive`](derive.md). It preserves text runs, component links and instance overrides.

## What is verified

1. The reader captures each page-to-target path with IDs, types, names and sibling positions, plus the selected layer tree. It rechecks the set after all asynchronous lookups. The host checks order, tree structure, request membership and consistency where selections overlap.
2. The plan binds the index, source receipt, ordered paths, individual content hashes and combined hash, recipe and options. Compare these with the intended material. [Apply the new proposal](explore.md#authorize-and-draw) under the active authorization mode.
3. The writer compares the source set before authorization, captures it again afterward and rechecks it before drawing. A separate read verifies the draft and its sources. A verified exploration's `focus` result links back to the source receipt. An unexpected change or missing source stops confirmation. Inspect the journal before taking any further action.
4. Revision and promotion observers also verify a native PNG for each source. They preserve the full ordered set across resident attachments and CLI restarts. All source pages are excluded as promotion destinations. Lost confirmation requires read-only reconciliation. Never repeat a write to obtain a receipt.

**Limits.** A set covers at most 10,000 layer occurrences, counting repeated descendants, and 128 path entries per target including its page. Only the selected subtree's captured properties and ancestor identities and positions are pinned. An ancestor's complete style requires selecting that ancestor too. A revision or promotion needs every source to be exportable with positive dimensions. Existing evidence limits still apply, including 12 MiB per PNG and 32 MiB per transmitted message. The CLI splits large write-verification captures into ordered parts and checks their total against a 160 MiB limit. An incomplete transfer cannot issue a permit or complete verification. Choose the smallest useful subtrees. The eight-frame limit applies to every exploration. Later verified rounds can extend an earlier review when their checkpoints and exact page history match.
