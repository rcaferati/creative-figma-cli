# Inspect and recover an operation

[CLI overview](../README.md) · [Desktop setup](local.md) · [Chrome setup](browser.md) · [Operation contract](operations.md)

**A lost reply can follow a successful write.** Keep the operation ID. Stop dependent changes until you know what happened. Never run the write again to obtain a receipt.

## Start offline

```sh
creative-figma status
creative-figma history
creative-figma inspect --operation "$OPERATION_ID"
```

These commands read the local journal in the same private home that ran the operation. They work with Figma closed and leave a staged bridge untouched. They neither initialize the home nor open a connection. Use the ID of the write in question. A revision or promotion has its own ID, separate from the original exploration.

- `status` returns counts by outcome and an `attention` list. Check that list even when the command exits successfully.
- `history` returns `operations`, newest recorded event first. If only a plan exists, its file modification time provides the ordering.
- `inspect` adds milestones, the original interruption, verified receipt information when available and the history of reconciliation attempts. `next` describes the next safe action. The reports omit document titles, design content, pairing codes, file paths and raw editor exceptions.

The journal checks local records and evidence. It cannot tell you whether the document changed after the observation. A missing home means an empty history. Check the home before concluding an operation never ran.

| Status | What to do |
| --- | --- |
| `prepared` | No write attempt has started. A live check or approval prompt can still be in progress. Check the active process and original expiry before proceeding. |
| `started` | Check for an active process. The attempt is spent. Do not relaunch it. |
| `refused` | No permit was issued. Resolve the refusal and prepare a fresh proposal if needed. |
| `write-unresolved` | A permit was issued and the host has no confirmed outcome. Wait for active work to stop and reconcile. |
| `created-unverified`, `revised-unverified`, `promoted-unverified` | The writer acknowledged the change. Obtain a fresh independent observation. |
| `verified` | A successful observation is on record. Check `verifiedAt` and any later failed attempt before relying on it. |
| `damaged`, `ambiguous` | Evidence is inconsistent or the ID occurs in multiple journals. Preserve the files and investigate locally. Reconciliation refuses these records. |

A failed preflight or a declined prompt does not spend a proposal. If the journal still shows `prepared` and the original writer process has stopped, resolve the cause before considering a fresh live check and authorization. Once `started` appears, the operation is spent even if the second check prevented a permit.

## Checking an earlier edit

Suppose two approved revisions moved a label first to x = 2 and then to x = 3. Checking the first position against the current design would flag an intentional change. When the verified captures connect exactly, `reconcile` and `revise --verify` return `superseded` with exit code 2, the newer operation ID in `supersededBy` and a read-only command in `next`. Run that command to verify the current result. The original receipt stays intact. The redirect records no new observation and issues no permit.

The same check covers successive promotions from the same draft to the same destination. Each verified result must match the next starting capture, including layers, renders, references and prior copies. Camera position and zoom may differ between operations.

An older CLI may already have recorded a mismatch. Check `status` and follow the successor command if one is shown. A fresh successful check of the linked result can clear that hold. `inspect` keeps the original `latestAttempt` and identifies the successful check in `resolvedBy`. Missing evidence, unrelated writes and unexplained changes cannot clear a hold.

## Viewport changes

The CLI checks the current page, selection, zoom, center and visible bounds during the operation. It never moves the canvas back. A revision or promotion needs a matching view through its first successful verification, even if confirmation was lost. A pending write cannot use a later zoom change to relax this check. Keep the original view while a plugin is paired.

Once that exact operation has a verified receipt, a later read-only check can start at a different zoom, center or window size. The verifier checks the original write again against the stored evidence. The new capture must match the verified design, including the page, selection, provenance, layers and native renders. A change during the observation still stops it.

For a successful recheck with a different viewport, the receipt reports `viewUnchanged: false`, `viewportChangedSinceWrite: true` and `viewportBaseline` naming the strict receipt. The new view is retained in its own capture. The original verification and earlier diagnostics stay in the journal. A successful fresh observation clears the attention item. An offline replay in a separate home leaves the active journal untouched.

## Interpret a failure

After an attempt starts, failures report an operation ID, outcome, reason and next step. Where known, `role` distinguishes writer from observer and `stage` identifies the step. For example, a writer reporting `plugin-task-failed` at `create-page` encountered a problem during page creation. The stage cannot establish the underlying cause or prove the absence of side effects. A lost connection may reveal only the host's last wait, such as `wait-for-result`. Older interruptions can have `stage: null`.

On Desktop, a compiler failure occurs before dispatch. Check the command line tools and SDK for `swift-toolchain-unavailable`, inspect the local build environment for `swift-build-failed` or `swift-build-timeout`, and check ownership and permissions for `swift-cache-unsafe`. Use `creative-figma health` to check the launcher without dispatching a plugin.

## Browser proof

Chrome 159 on macOS exposed the editor without private plugin markers. Browser drawings and promotions instead save a private `browser-proof.json` after the owner checks the writer result and before acknowledgment. The record ties the issued nonce to the operation, proposal digest, workspace, file key, writer instance and exact page and frame or copy IDs. No shared metadata is written. The observer still needs matching live objects, structure and renders. Revisions use their before capture and change checks.

If the owner disappeared before retaining proof, even a matching page name, image or returned ID cannot fill the gap. Missing or inconsistent proof can leave an unresolved write or damaged journal. Preserve the original home, stop further writes to the file and investigate. Never reconstruct a checkpoint. This local mechanism still needs live verification after reload and against a lookalike.

## After losing a resident

Check `creative-figma status` and `creative-figma resident status` in the original private home. If the original resident is still paired, follow the [session checks](local.md#after-a-pause-or-sleep). A stale session cannot be used to detach a replacement.

For Chrome, run `creative-figma browser status` in the same private home. If the owner stopped or the editor changed, follow [browser recovery](browser.md#recover-and-stop). Rebind the original file with `creative-figma setup --browser --file-key "$KEY"` and check health. Never use Desktop `init` to repair a browser home.

On Desktop an abrupt worker exit can leave the managed plugin entry and socket files behind. An unavailable resident alone cannot establish that no reader or operation is active. Leave the files in place and inspect any pending write first.

If the worker has definitively exited, no other operation is running, and setup reports `bridge-not-idle`, run `creative-figma init` in that same home. It takes the exclusive listener lock and restores the managed entry to idle. A busy listener or an unrelated registration must be investigated separately. Leave the operation journal intact.

Pair explicitly with the original document. The new resident replaces stale socket paths when it opens its own connections. Use the new session for read-only reconciliation of any uncertain write. Never replay an edit to test whether it landed.

## Reconcile with the editor

```sh
creative-figma reconcile --operation "$OPERATION_ID"
```

This step requires the original Design file in an inactive editor. Use fresh [Desktop observer pairing](local.md#establish-identity) or the verified Chrome owner. The CLI chooses the reader from the journal. It sends no recipe or write grant. For each observation it stores a new local attempt and any new evidence separately. A [superseded result](#checking-an-earlier-edit) points to the current operation before observation. The interrupted operation retains its original reason and acknowledgment state.

| Operation | What the fresh observer checks |
| --- | --- |
| [Exploration](explore.md) | Draft identity, frame IDs, order, layers, renders, reference and index. Without a writer receipt, the observer also requires a matching Desktop marker or browser proof for exactly one draft. |
| [Revision](revise.md) | The requested changes, previous capture, surrounding layers and native renders. For a [coordinated correction](revise.md#coordinate-a-layout-correction), a partial observation lists each assignment as applied, untouched or ambiguous. Never infer that the list was atomic. |
| [Promotion](promote.md) | The approved copies, their order and destination, source frames and previous entries. |

New Desktop drawings record a correlation ID with the local permit. The writer stamps the new page with that ID, its operation ID, page ID and logical frame IDs only after the recipe and its structural checks finish. A partial page can carry an operation tag without a completion marker. The observer refuses to adopt an unmarked page, a duplicate, an unexpected order or a mismatched ID. This marker is neither proof of file identity nor a snapshot of every layer. Inspect the freshly captured design before making any later change.

If an older draw has neither a writer receipt nor a completion marker, automatic positive recovery is unavailable. `draft-not-found` describes one observation. Even repeated empty observations cannot exclude a late arrival or a transient change. Keep the operation unresolved.

A verified result exits **0**. An inconclusive observation returns JSON and exits **2**. An invalid command, unissued operation or invalid journal exits **1**. A later failed observation returns to the attention list without erasing prior verification. All proof is local to the observed scope and time.

## Authorization recovery

Run `creative-figma auth status` in the original private home. For new writes, `inspect` and `history` retain the authorization mode used when the operation started. A later change of mode does not change that history or cancel an issued permit.

If `authorization-busy` persists after a crash, keep automatic work paused. After confirming no policy change is running, the operator can remove the empty `authorization.lock` directory in that home. Use `creative-figma auth revoke` to restore Manual mode, including after `invalid-authorization`. Keep `authorization.json` in place. Removing the file would select the default mode. Inspect any pending write before continuing.
