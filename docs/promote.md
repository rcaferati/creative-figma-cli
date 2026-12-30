# Promote an approved design

[Local setup](local.md) · [Drawing and review](explore.md) · [Revisions](revise.md) · [Last Light](../examples/last-light.md)

Promotion places an editable copy on a separate page in the same file. The selected draft and every other alternative stay on the review page. For Last Light, approve the revised cover at 20:00 while keeping the chart at 19:30.

## Identify the exact review

Use `creative-figma context --operation "$ID"` for a verified exploration or revision. Take `operation`, `baseline` and `frames[].id` from the same result. Prepare a new proposal that names the chosen frames and destination.

Inspect the verified receipt, layers and PNGs together. Use the operation ID and the **last directory name** from the same receipt. Keep the prefix on that directory name.

| Chosen state | `--from` | `--baseline` |
| --- | --- | --- |
| A reviewed exploration | Exploration operation UUID | `review-<uuid>` |
| A verified revision | Revision operation UUID | `after-<uuid>` |

For the revised cover, set `REVISION_ID` to the revision receipt's `operation`, `AFTER` to the last part of its `directory` and `COVER_ID` to the top-level frame ID in that directory's `layers.json`. The time label is a child of that frame. Using the earlier review would request the cover at 19:30.

Keep the intended document open. You can view the draft or an existing destination during promotion. The CLI identifies the pages by ID. A managed Desktop document resident records the view separately from the design. A conflict stops the work without switching pages or restoring a previous view. End a separate reader you own with `creative-figma end-reads` before starting an author.

## Choose one destination

**Create a new page.** Prepare this proposal offline. Creating a new destination is outside a page scope. If the name is already in use, stop and check the document.

```sh
creative-figma promote --from "$REVISION_ID" --baseline "$AFTER" \
  --frame "$COVER_ID" --new-page "Last Light · Approved"
```

**Append to an existing page.** Set `PAGE_ID` from the page index. A fresh read checks the current destination before authorization. A page scope must match that destination ID.

```sh
creative-figma promote --from "$REVISION_ID" --baseline "$AFTER" \
  --frame "$COVER_ID" --destination "$PAGE_ID"
```

An existing destination must differ from the draft. A [pinned source page](sources.md) may receive copies when the destination read confirms the original frames and all source checks pass. For a source-free batch added to an existing page, the page visible at the initial index read can also be the explicitly chosen destination. The empty starting page of a blank-file exploration stays protected. Every top-level entry on the destination must be a frame. The destination can contain up to 64 frames including the proposed copies. Each proposal still selects up to eight frames. The first copy on an empty page starts at (0, 0). Otherwise, copies go to the right of the existing entries at y = 0, with an 80 px gap. Existing frames stay in place.

Before issuing a permit, the CLI measures the destination and reserves room for the selected frames. The destination can hold up to 80,000 layers. The full evidence envelope including the source, destination, references and index has a 160 MiB limit. Preflight reserves 4 MiB for overhead and growth. Each entry must fit the ordinary 10,000-layer and 30 MiB draft limits. An oversized proposal stops with `destination-full`. The estimate allows for new IDs and positions. The observer checks the actual size after export. It sends multi-frame destinations one entry at a time. The host validates each entry, then checks the complete order and cross-frame identities. Earlier entries remain protected through the last export.

For several frames from one baseline, pass the IDs once in the intended order, for example `--frame "$CHART_ID,$COVER_ID"`. Use commas without spaces. This places the chart first. Check the resulting order and coordinates before applying the proposal.

## Apply the proposal once

Set `PROMOTION_ID` to the new promotion's `plan.operation`. The earlier drawing or revision permit cannot authorize this copy. Use [Autonomous or a matching scope](first-session.md#choose-an-authorization-mode). In Manual the operator uses `approve` in a private terminal.

```sh
creative-figma apply --operation "$PROMOTION_ID"
```

Pair the writer first. It checks the selected designs and destination against the proposal before authorization. Review the file, source, selected frames, destination, placement and digest. After authorization the writer checks again before requesting a permit. Changes to the approved source or destination require another review. Desktop tags new copies and any newly created page with the operation ID. Chrome retains their exact IDs in the [private browser proof](recovery.md#browser-proof).

After the write, a fresh observer checks the result independently on the same resident. Add [`--background-key "$KEY"`](local.md#background-pairing) to live Desktop commands for automatic pairing. For an [explicit author session](local.md#author-sessions), use `--session "$SESSION"` alone. [Chrome](browser.md) handles pairing automatically.

## Inspect the result

The promotion receipt separates `execution` from `rendering`. An exact match of layers and pixels needs one independent observation. When computed paint bounds or pixels vary, the CLI reads again without a write permit. If the writer’s reply was lost, matching operation evidence and exact rendered pixels are required, even when the bounds difference is explained. A clean second observation can resolve a transient discrepancy.

A translated copy may qualify as `bounded-edge` after two matching observations. Every editable layer and every protected source, reference and previous entry must pass the normal checks first. The standard edge check allows up to ten pixels per million, capped at 64, with channel differences of at most 16 out of 255. It accepts isolated opaque points or pairs along a high-contrast edge.

For copies moved to or from coordinates of magnitude 4,096 px or greater, the verifier can also recognise a thin line of antialiasing differences. Each changed pixel must intersect the same visible painted layer in both exports, with measured rounding on a translated axis. The layer's paint must move by at most 1/256 px relative to its frame. Both images must show stable opaque neighbours with contrast in the changed channels. Each changed pixel may touch at most two others. The limit is one pixel in 4,096, capped at 512, with channel differences up to 32 out of 255. The sum of the largest channel changes must stay within the frame pixel count divided by 256. The receipt identifies this check as `translated-ink` and records that sum as `coverage`.

For a longer straight stroke, the verifier can check each extra pixel against the native line segments in both frames. It projects only solid, centred strokes up to 4 px wide along unrotated straight paths. A diagonal line can have up to four changed neighbours per sample. A filled 2×2 patch or a sample with five or six changed neighbours requires two distinct nonparallel strokes that meet in the same pixel neighbourhood in both frames. On a verified stroke the contrast pair can move together if both images still show the edge. For a translucent solid rectangle over a vector, the verifier can account for the reduced contrast if the rectangle covers the entire sample and its neighbours. This allowance is limited to eight levels per channel. Samples outside those segments retain the previous limits. The combined ceiling is one changed pixel in 1,024, capped at 2,048, with total coverage limited to the pixel count divided by 64. The `translated-stroke` receipt records the count and coverage supported by the path.

All three checks require the writer's acknowledgement and two independent matching observations. Neither applies to revisions or protected artwork.

Larger repeatable differences leave the copy under visual review. See [recovery](recovery.md#render-review) before using that copy.

After a reload Figma can recompute the painted bounds of rectangles, ellipses and vector paths. For protected source frames, copies at the same position and previous destination entries, the verifier checks each edge and the span against the float32 precision at that position. The edge limit is capped at 1/8192 px below a layout scale of 1,024 px and 1/2048 px up to 8,192 px. Beyond 8,192 px the unchanged layout must independently justify a larger step, up to 1/64 px. Editable geometry, paths, styles, transforms and text must match, as must decoded pixels and color information. A difference between approval and preflight preserves the approved frame separately under its original hash. Two independent observations must agree, and the result must stay within the limit relative to both the approval and preflight. The receipt lists the affected layer IDs in `roundedSourceInk`, `roundedSiblingInk` or `roundedPriorInk`.

The single-use permit allows ten seconds to begin a mutation. Creating a requested destination consumes that permit. Loading the new page and placing copies share a bounded execution clock. The writer rechecks the original source, placement and empty destination before cloning. If interrupted, preserve any partial result and reconcile the original operation by reading only.

Check the source and copy IDs in the verification result. Each new frame has its own editable layers. The observer compares layer trees with remapped IDs, placement, component links, overrides and rendered pixels. It also checks the original drafts, reference, prior destination entries and observed editor view. Inspect the spacing and choice of design yourself.

The native clone may briefly appear on the source or active page. The writer checks the new frame ID and places the copy immediately, without waiting between cloning and placement. The checks cover observed states and supported properties. They cannot establish uninterrupted preservation, automatic rollback or cloud synchronization. Keep the local evidence private.

## Recover without copying again

After an interruption, use the same promotion ID to inspect the local journal. This command leaves the editor untouched.

```sh
creative-figma promote --status "$PROMOTION_ID"
```

Read `attention` and `next` alongside `status`. A `verified` status preserves the first successful receipt. If a later check fails, `attention` becomes `true` and `latestAttempt.reason` explains why. For example, `unexpected-copy` means the observed copy no longer matches the approved source or its identity. Pause dependent writes and follow `next` to recheck the same operation. A successful recheck clears the warning and keeps the original receipt.

| Outcome | What to do |
| --- | --- |
| `prepared` | Inspect the proposed change. It expires in 15 minutes. |
| `started` | This attempt has begun. The operation is spent. Check the running process and wait for its journal before considering further action. |
| `refused` | No permit was issued. Inspect the reason. A new attempt needs a fresh proposal and authorization. |
| `write-unresolved` | A permit was issued and the confirmation is missing. Inspect the document without repeating the write. |
| `promoted-unverified` | The writer reported placement. Retry only the independent observation. |
| `verified` | Check for a later warning before relying on the receipt. Keep the original operation record. |

Observe an issued promotion with this read-only command.

```sh
creative-figma reconcile --operation "$PROMOTION_ID"
```

Reconciliation checks the identified result against the approved proposal and saved evidence. It has no write grant. An empty read can precede a late copy. If the result is missing, incomplete, duplicated or inconsistent, keep the evidence and stop dependent writes. Never repeat the promotion to recover a receipt.

The managed Desktop document resident records [view changes](recovery.md#viewport-changes) separately from the artwork. The original receipt stays intact. Changed destination identity, copy IDs, provenance or protected content still fail the check.

An unresolved permit blocks other promotions of the same exploration, even when the other proposal was prepared earlier. The first successful verification remains in the journal. A later read can detect drift without rewriting that record. A verified result with `acknowledged: false` means the observer found and checked the copy after the writer's confirmation was lost.

For a stationary copy, the receipt records remeasured vectors in `roundedVectorInk` and other eligible shapes in `roundedShapeInk`. A vector needs matching path data. Both reads must verify the source, prior entries, copy identity, and decoded pixels including color information. A discrepant first reading can also be resolved by an exact second one.

For translations, the verifier can reconstruct each child origin from its parent and unchanged local transform. This accounts for rounding across several nested frames. An exact layout box can also serve as its frame’s paint box. When a box crosses zero, the recorded width may be less precise than either painted edge. Each reconstructed endpoint must reproduce the measured width. Both edges must agree within their rounding intervals under one consistent translation, including ties to even. The positional allowance is bounded by the verified layout scale and capped at 1/16 px. Local geometry, the stationary axis, text and styles remain strict. Promotions also check exported pixels.

The result's `directory` contains the source renders, a PNG of each copy, and a mapping from every original layer ID to its approved counterpart. The plan and journal live under `promotions/<uuid>/` in the private home. Keep this directory private because it contains editable design content.

A stroked vector without effects can also accumulate rounding when a nested container moves. After checking the parent transforms and independently reconstructing both child origins, the verifier compares each painted edge relative to its own origin. Both local edge differences and the span difference must be less than one float32 step at the larger absolute layout origin, capped at 1/16 px. Path data, stroke, local geometry and the stationary axis still have to match.
