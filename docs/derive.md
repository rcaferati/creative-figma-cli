# Compose a new draft from native copies

Take a heading from one direction and a grid from another. Keep the two originals, the text runs and the links to their components. The new draft lives on its own page and has its own editable layer IDs.

## Prepare one proposal

[Find the two source IDs](sources.md) in the same Figma Design file. Start from the original base page. With no active session, use [Desktop pairing](local.md#establish-identity) or the [bound Chrome owner](browser.md#read-and-prepare) for this read.

```sh
creative-figma explore --title "$TITLE" --page "Third direction" \
  --derive --sources "$HEADING,$GRID" --recipe stack-sources
```

The [bundled example](../examples/derive/stack.mjs) stacks unrotated pieces in their input order with a 32 px margin and a 24 px gap. The command captures the index and sources together and stops at a local proposal. The reader has no write capability.

For an existing reader, capture the index first. Follow with the native source set on that same reader. End the reader you control before drawing.

```sh
creative-figma read --sources "$HEADING,$GRID" --native --title "$TITLE" --session "$SESSION"
creative-figma end-reads --session "$SESSION"
creative-figma explore --title "$TITLE" --page "Third direction" \
  --derive --index "$INDEX_RECEIPT" --reference "$NATIVE_RECEIPT" --recipe stack-sources
```

The proposal binds the ordered source IDs, page paths, layer evidence, native mode, recipe bytes, options and destination. Inspect each path and the actual recipe. The operator can authorize the single proposal in a trusted terminal with `creative-figma approve --operation "$OPERATION" --recipe stack-sources`. Custom recipes use their own file path in both commands. A new page can be visible to collaborators. The [approval rules](explore.md#authorize-and-draw) apply to every write.

## Choose the composition

Supply any trusted standalone recipe via `--recipe ./compose.mjs`. The following example places the grid at the left and the heading beside it. Use unrotated sections for this example.

```js
export async function compose(api, page, options, check) {
  const [headingId, gridId] = api.sourceIds
  const heading = await api.getNodeByIdAsync(headingId)
  check()
  const grid = await api.getNodeByIdAsync(gridId)
  check()
  const frame = api.createFrame()
  frame.name = 'Third direction'
  frame.resize(Math.ceil(grid.width + heading.width + 96), Math.ceil(Math.max(grid.height, heading.height) + 64))
  const body = api.cloneIn(frame, gridId)
  body.x = 32
  body.y = 32
  const title = api.cloneIn(frame, heading)
  title.x = grid.width + 64
  title.y = 32
  return [frame]
}
```

- Use `api.cloneIn(parent, source)` with an exact pinned ID or the protected handle returned for that ID. A source handle stays read-only. A native copy is placed synchronously before the recipe regains control.
- Choose an owned, unlocked parent already inside the draft. A whole frame can go straight onto the new page and be returned as a design. New containers around copied pieces can use ordinary native drawing tools. Keep the copied subtree intact during creation. Translate its root with x and y. Rotation, scaling, layout-induced changes and nesting another copy inside the first can invalidate the comparison.
- Pin 1–16 distinct scene roots, on any pages of one file. Use each at least once. Repeated copies are allowed. Select the entire linked instance for its overrides. A detached instance child, missing component link, locked source path or incomplete geometry cannot establish this proof.
- Return 1–8 top-level frames. Limits include 128 placements, 10,000 layer occurrences per source set and 10,000 observed draft layers in total. The existing [message and export limits](sources.md#what-is-verified) still apply.
- For a reinterpretation that redraws or changes the content, ordinary `--sources` exposes the same ordered IDs and read-only lookups. Native copying is opt-in. Only the dedicated writer runs trusted recipe code. An author or resident session can review, revise and promote after creation.

## Check what happened

A fresh observer checks all pinned sources, page membership, layer order, fresh IDs, text and styles, transforms and bounds, component links and remapped instance overrides. It captures the resulting frames as PNGs. The comparison is structural. A new background, masking or clipping can affect appearance, so inspect the exported design.

```sh
creative-figma focus --operation "$OPERATION"
creative-figma focus --operation "$OPERATION" --node "$COPIED_CHILD"
```

The summary lists each copied root and its layer count. For a copied descendant, `target.origin` identifies the original layer, source root and copy root. The private review holds `derivation.json` with the complete ordered mappings. Its hash is recorded in `verified.json`. An eligible [revision](revise.md) gets a new approval. When it changes a copied layer, a later exact review reports `derivedAfter` and checks the recorded revision chain back to the original copy.

Earlier explorations remain independently reviewable when later pages match their local verified operations, checkpoints and exact preceding indices. Unrecognized pages, invalid receipts or a changed pinned path block confirmation. This check identifies later pages without traversing all their unrelated artwork. Only the declared source trees and captured fields are protected as references.

If confirmation is lost, use [read-only reconciliation](recovery.md). The completed page must match the Desktop marker or [private browser proof](recovery.md#browser-proof) and copy claims. A partial page can remain after a failure. The CLI never reruns the recipe to recover evidence. It never selects a source page or uses pointer input. Native factories can temporarily attach new nodes elsewhere before synchronous placement. A trusted recipe is executable editor code and must be reviewed.
