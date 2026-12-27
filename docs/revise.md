# Revise reviewed layers

[Local setup](local.md) · [Drawing and review](explore.md) · [Last Light](../examples/last-light.md)

Use `revise` for a precise change or a [coordinated correction](#coordinate-a-layout-correction) on a draft created by `explore`. For example, move the event on poster A to 20:00 and keep poster B at 19:30. The writer receives fixed assignments. It cannot run a drawing recipe.

## Continue after an edit

Run `creative-figma context --operation "$REVISION_ID"`. Its `parentOperation` identifies the original exploration. Run `creative-figma review --operation "$EXPLORE_ID"` with that ID, then use the fresh review directory for the next revision. The revision’s own `after-…` receipt can go directly to promotion. When the task calls for additional screens, use [explore with the existing page ID](explore.md). Never redraw an unsupported change as a new page.

## Choose the baseline

Use `creative-figma context --operation "$EXPLORE_ID"` for the baseline and eligible IDs. The `characters` property replaces an entire line. Give the text layer an explicit name when creating it. Older reviews lack automatic naming metadata, so refresh those before relying on the edit list. The writer always checks the live layer.

Start with a verified exploration or `review` receipt. Inspect the review PNGs alongside `layers.json` and set the shell variables below from that review. You can keep the draft open and the target selected. The CLI checks the draft ID, ownership, layer path and expected values again before assigning anything. It never selects a page or layer. If a conflicting edit arrives, inspect the journal and refresh the review before proposing further changes.

| Variable | Source |
| --- | --- |
| `EXPLORE_ID` | The receipt's `operation` UUID |
| `BASELINE` | The final component of `directory`, including the `review-` prefix, as in `review-<uuid>` |
| `FRAME_ID` | The reviewed cover frame's ID |
| `TIME_ID` | The ID of its **Time** text layer with the original 19:30 line |

Prepare a proposal locally. Pass the whole line as a JSON string. The outer single quotes protect the JSON double quotes in the shell.

```sh
creative-figma revise --from "$EXPLORE_ID" --baseline "$BASELINE" \
  --frame "$FRAME_ID" --node "$TIME_ID" \
  --property characters --value '"Saturday, 19 September · 20:00"'
```

The proposal pins the exploration, review, frame, target, ancestor path, old value and replacement. Use IDs even when a layer has a unique name. For a separate opacity proposal, set `LEAF_ID` to the ID of an eligible leaf in the same frame and pass a JSON number.

```sh
creative-figma revise --from "$EXPLORE_ID" --baseline "$BASELINE" \
  --frame "$FRAME_ID" --node "$LEAF_ID" \
  --property opacity --value 0.5
```

The target and its ancestors must be visible, unlocked and unrotated. All ancestors below the page must be frames with auto layout off. The CLI refuses instance branches, masks, variable-bound properties and unchanged values.

- **Text** requires a manually named, left-aligned, single-line layer with automatic width, one style run and an available font. Supply a nonblank line of up to 4,096 UTF-16 code units.
- **Opacity** accepts text, rectangles, ellipses, polygons, stars and vectors. The plan shows the value rounded to single precision. It must be greater than zero and at most one.

## Coordinate a layout correction

Use `creative-figma focus --operation "$EXPLORE_ID" --node "$NODE"` to read current values and eligibility from the saved review. Check `target.layout.editable` and `target.layout.blocked` for geometry and appearance. The existing `target.editable` still covers text and opacity. Use a fresh review when the design has changed.

Save an ordered array as `corrections.json`. This example widens a rectangle to the left while keeping its right edge fixed, moves its label left and lowers a date line. Replace the IDs and final values with ones from the reviewed draft.

```json
[
  {"frame":"1:10","node":"1:12","property":"x","value":52},
  {"frame":"1:10","node":"1:12","property":"width","value":324},
  {"frame":"1:10","node":"1:13","property":"x","value":81},
  {"frame":"1:20","node":"1:21","property":"y","value":106}
]
```

```sh
creative-figma revise --from "$EXPLORE_ID" --baseline "$BASELINE" --edits-file corrections.json
```

Use `--edits '…'` for an inline JSON array. Use the single-property flags for any eligible assignment, including `x`, `y`, `width` or `height`. Append `--session "$SESSION"` to propose through a paired author. The proposal itself stays local.

- Supply 1–64 assignments within 48 KiB. Each object has exactly the four fields shown. One list may span several frames from the same review. Set each property of each node once. Use absolute values in the parent’s local coordinates. The proposal records the single-precision values Figma will receive.
- Move ordinary leaves and static nested frames. A moved frame carries its contents rigidly. Keep all targets within the owning frames. No top-level frame edits, moving both ancestor and descendant, rotated paths, masks, hidden or locked branches, instance edits or auto-layout dependencies.
- Resize a rectangle or empty static frame on a fixed, unbound axis. Populated frames and shared component definitions need a separate account of how changes would propagate. Coordinates are nonnegative and widths start at 0.01 px. The maximum value is 1,000,000 px, subject to containment.
- Change a manually assigned `name` with a JSON string. A pure rename must preserve every pixel.
- Use `fill` with a JSON hex string such as `"#3467ee"` on a shape with one unstyled solid fill. The paint opacity and other settings stay intact. Adjust uniform `cornerRadius` or `strokeWeight` on eligible rectangles or static frames. Values are in pixels.
- Use `fontSize` on eligible single-run, auto-sized text without a linked style. The independent read checks the new dimensions and rendered ink.
- Include eligible `characters` and `opacity` changes using the same array syntax. Font loading and validation happen before assignment. Check the resulting fit of replacement text against the native export.

## Apply one revision

Inspect the plan and its digest. Use the **new revision operation ID** from `plan.operation` as `REVISION_ID`. The plan expires in 15 minutes. The agent can apply the revision under [Autonomous or a matching scope](first-session.md#choose-an-authorization-mode). In Manual the operator uses `approve` in a private terminal.

```sh
creative-figma apply --operation "$REVISION_ID"
```

The resident checks the live draft before authorization. A single text or opacity edit can preserve unrelated sibling changes already present in the live capture. A coordinated correction requires every reviewed frame’s layers and PNG to match the review.

Check every assignment in order. The writer loads required fonts and rechecks the live state before a permit can be issued. It checks targets again before assignment, applies changes in order and reads back each value. Figma can leave a partial edit if a setter fails. The writer stops at the first failure and never retries or rolls back.

After the write, a fresh observer checks the result independently on the same resident. Add [`--background-key "$KEY"`](local.md#background-pairing) to live Desktop commands for automatic pairing. For an [explicit author session](local.md#author-sessions), use `--session "$SESSION"` alone. [Chrome](browser.md) handles pairing automatically.

## Check the comparison

The observer reads the result independently. The host compares it with the live capture immediately before the write. A `verified` result covers the following evidence.

- **Layers.** The requested value must match. Text changes can update the run's characters and end offset, the native width and the ink bounds. Other captured properties, layer order, IDs, styles and component links must match.
- **Pixels.** The edited frame's scale-one PNG is compared pixel by pixel. The allowed regions include both layout and painted bounds with a two-pixel margin. Protected exports must match in decoded pixels and color information. File hashes still protect stored evidence. A frame can look unchanged when every verified change on it is at most 1/255 opacity or 1/256 px of movement or width. The receipt records this separately. Text edits and larger changes still need visible evidence. Any pixel outside the allowed regions fails verification.
- **Neighboring frames.** For eligible siblings the reader captures scale-one exports before and after the edit. The host checks the PNGs and stores fingerprints of the decoded pixels, dimensions and color profile. A change to computed paint requires matching evidence and the same local geometry and properties. Without a pair of fingerprints the trees must match exactly.
- **Computed paint.** Protected rectangles, ellipses and vectors can have small changes to measured paint bounds. The CLI checks editable fields independently, compares protected pixels and keeps the original review as a baseline. A second small difference cannot accumulate into a larger allowance.
- **Surroundings.** The comparison covers the draft page's top-level order, layer trees of additional roots, reference layers and page index. A managed Desktop document resident records page, selection and viewport changes separately from the artwork.

For coordinated corrections, open `comparison.html` in the verified output directory. Keep it beside the PNGs and the sibling `before` directory. The checkbox outlines the expected old and new areas, including ink overhang and a two-pixel margin. Check the rendering field for changed, partly unchanged or unchanged frames. The pixel check uses the union of the regions on each frame. The gap between disjoint regions stays protected. Moving a frame changes its descendants' absolute bounds while preserving local values. Use `creative-figma focus --operation "$REVISION_ID" --changed` for the ordered before and after values. The verified report records `changes` and per-frame `comparisons`.

For single text and opacity edits, compare the PNGs in `beforeDirectory` and `directory`. Check `changedFields`, `pixels.changedPixels`, `pixels.bounds` and `pixels.outsidePixels`. If `matchedOriginalReview` is false, the captured draft layers already differed from the review before the assignment. Inspect that difference separately.

Inspect the changed region for clipping, overlap and readability. Matching captures cannot establish what happened between them, protect unobserved pages or prove cloud synchronization. An unexpected difference can come from another editor. The CLI does not undo it.

## Recover without another assignment

The private home stores `revisions/<uuid>/` with `plan.json`, `started.json`, the `before/` capture, `issued.json` when the permit is issued, and `changed.json` when the writer acknowledges. Successful verification records the comparison in `after-<uuid>/verified.json`. Keep the evidence private. It contains design content.

| Outcome | Next step |
| --- | --- |
| `refused` or an underlying error before the permit | Check the reason and the current review. A started operation is spent. Prepare a fresh proposal if needed. |
| `revised-unverified` | The writer acknowledged. Inspect the mismatch or missing evidence, then retry only the observer. |
| `write-unresolved` | The permit was issued and confirmation is missing. The change may already exist. Inspect the current state without repeating the write. |

After a permit was issued, including a lost reply, check the result with this read-only command.

```sh
creative-figma revise --verify "$REVISION_ID"
```

For a coordinated correction, run `creative-figma reconcile --operation "$REVISION_ID"` to inspect an interrupted result. If the observed document fails comparison, `assignments` lists which values match the proposal (`applied`), match the original (`untouched`) or cannot be attributed to either (`ambiguous`). These labels describe observed values only. A failed capture cannot establish any of them. A partial result remains unverified. Keep the evidence, inspect the design and prepare a new proposal before any corrective write.

Verification needs no new write grant. A verified receipt with `acknowledged: false` means the observed state matches the requested change even though the writer's reply is missing. If the result remains uncertain, keep the records and stop dependent writes. For a later edit, obtain a fresh review of the original exploration and authorize a new proposal.

Once the revised design is approved, [promote it](promote.md) using the revision operation ID and its verified `after-<uuid>` directory. The earlier exploration review still describes the design before this edit. A [later observation from a different viewport](recovery.md#viewport-changes) remains usable for promotion while its original strict verification is intact.
