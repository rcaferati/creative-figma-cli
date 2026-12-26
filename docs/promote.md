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

Keep the original reference page selected and the intended document open in inactive Figma Desktop. End any reusable reader with `creative-figma end-reads` before dispatch.

## Choose one destination

**Create a new page.** Prepare this proposal offline. Creating a new destination is outside a page scope. If the name is already in use, stop and check the document.

```sh
creative-figma promote --from "$REVISION_ID" --baseline "$AFTER" \
  --frame "$COVER_ID" --new-page "Last Light · Approved"
```

**Append to an existing page.** Use this alternative when an approved page already exists. Set `PAGE_ID` from the page index. Pair the fresh observer so the proposal can capture the current destination before authorization. A page scope must match that destination ID.

```sh
creative-figma promote --from "$REVISION_ID" --baseline "$AFTER" \
  --frame "$COVER_ID" --destination "$PAGE_ID"
```

An existing destination must be separate from the original active page, the draft and every [pinned source page](sources.md). Its top-level entries must all be frames. The CLI supports up to eight frames on the destination including the proposed copies. The first copy on an empty page starts at (0, 0). Otherwise, copies go to the right of the existing entries at y = 0, with an 80 px gap. Existing frames stay in place.

For several frames from one baseline, pass the IDs once in the intended order, for example `--frame "$CHART_ID,$COVER_ID"`. Use commas without spaces. This places the chart first. Check the resulting order and coordinates before applying the proposal.

## Apply the proposal once

Set `PROMOTION_ID` to the new promotion's `plan.operation`. The earlier drawing or revision permit cannot authorize this copy. Use [Autonomous or a matching scope](first-session.md#choose-an-authorization-mode). In Manual the operator uses `approve` in a private terminal.

```sh
creative-figma apply --operation "$PROMOTION_ID"
```

Pair the writer first. It checks the selected designs and destination against the proposal before authorization. Review the file, source, selected frames, destination, placement and digest. After authorization the writer checks again before requesting a permit. Changes to the approved source or destination require another review. Desktop tags new copies and any newly created page with the operation ID. Chrome retains their exact IDs in the [private browser proof](recovery.md#browser-proof).

After the write, a fresh observer checks the result. In [Chrome](browser.md), the CLI handles pairing automatically. On Desktop, pair the observer or append [`--background-key "$KEY"`](local.md#background-pairing) to `apply` or `approve` to pair both plugins automatically. For an [existing author session](local.md#author-sessions), use `--session "$SESSION"` alone. The [trusted host protocol](explore.md#trusted-hosts) also requires a fresh live check before any decision.

## Inspect the result

Check the source and copy IDs in the verification result. Each new frame has its own editable layers. The observer compares layer trees with remapped IDs, placement, component links, overrides and rendered pixels. It also checks the original drafts, reference, prior destination entries and observed editor view. Inspect the spacing and choice of design yourself.

The native clone may briefly appear under its source parent before placement. The checks cover observed states and supported properties. They cannot establish uninterrupted preservation, automatic rollback or cloud synchronization. Keep the local evidence private.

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

For an issued promotion, pair a fresh observer with this read-only command.

```sh
creative-figma reconcile --operation "$PROMOTION_ID"
```

Reconciliation checks the identified result against the approved proposal and saved evidence. It has no write grant. An empty read can precede a late copy. If the result is missing, incomplete, duplicated or inconsistent, keep the evidence and stop dependent writes. Never repeat the promotion to recover a receipt.

After the first verified copy, a [later viewport change](recovery.md#viewport-changes) can be recorded separately from the artwork. The original receipt stays intact. Changed page, selection, copy IDs, provenance or content still fail the check.

An unresolved permit blocks other promotions of the same exploration, even when the other proposal was prepared earlier. The first successful verification remains in the journal. A later read can detect drift without rewriting that record. A verified result with `acknowledged: false` means the observer found and checked the copy after the writer's confirmation was lost.

Figma can round the computed ink bounds of a cloned vector. For a copy at the same position with **byte-identical PNGs** and matching vector paths, the observer accepts float32 ink rectangles within one single-precision relative epsilon of the axis scale, capped at 1/8192 px. It checks both edges and the extent. The receipt lists affected source IDs in `roundedVectorInk`. Positions, layout bounds, path data, transforms and styles still have to match. Source derivation uses the strict structural comparison.

The result's `directory` contains the source renders, a PNG of each copy, and a mapping from every original layer ID to its approved counterpart. The plan and journal live under `promotions/<uuid>/` in the private home. Keep this directory private because it contains editable design content.
