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
| `not-executed` | The operation stopped before its first change. Its permit remains spent. Use a fresh review and a new proposal if the change is still wanted. |
| `write-unresolved` | A permit was issued and the host has no confirmed outcome. Wait for active work to stop and reconcile. |
| `created-unverified`, `revised-unverified`, `promoted-unverified` | The writer acknowledged the change. Obtain a fresh independent observation. |
| `verified` | A successful observation is on record. Check `verifiedAt` and any later failed attempt before relying on it. |
| `damaged`, `ambiguous` | Evidence is inconsistent or the ID occurs in multiple journals. Preserve the files and investigate locally. Reconciliation refuses these records. |

A failed preflight or a declined prompt does not spend a proposal. If the journal still shows `prepared` and the original writer process has stopped, resolve the cause before considering a fresh live check and authorization. Once `started` appears, the operation is spent even if the second check prevented a permit.

## Keep the editor undisturbed

After inspecting the journal, check for an existing connection before starting a plugin. For an issued operation with no active writer, choose one way to [reconcile](#reconcile-with-the-editor).

- **Desktop with a trusted file key.** Check `creative-figma resident status` first. Use the same `--background-key` for a private check. Reuse a matching resident regardless of the active app or page. A [fresh connection](local.md#when-a-new-connection-is-needed) still depends on Desktop readiness. The key comes from the intended file URL. The CLI checks the pairing notification privately. Keep the key and notification out of logs and chat.
- **Explicit author session.** Check `creative-figma session-status --session "$SESSION"`. Use the same session if it still belongs to this exploration. For an explicitly started detached resident, [attach to the original resident](local.md#resident-bridge) once. Leave an unknown or busy session alone.
- **Chrome.** Check `creative-figma browser status` in the original home. Use the original bound owner. Omit `--background-key`.

Desktop automatically starts a resident for a live `explore`. This worker keeps the plugin paired across commands. Use the same `--background-key "$KEY"` for `apply`, the operator’s `approve`, `promote`, `review`, `revise --verify` and `reconcile`. For a keyed read use `creative-figma read --title "$TITLE" --file-key "$KEY"`. Each command can use the same connection without an explicit session. Preparing an offline proposal with `--index` and `--reference` needs no key or pairing.

A compatible managed Desktop resident can run a different recipe and return to an earlier exploration in the same file. Use the original operation ID and key for recovery. Leave the current view alone. When a recipe uses an unsupported native capability, stop and inspect the journal. The CLI never switches executors to retry it. Check for partial results after an issued permit. Preserve unresolved work and avoid dependent writes.

Before a keyed Desktop launch or handoff the CLI can wait passively for up to 30 seconds if Figma is in front or a menu is busy. If the block persists, `pairing-deferred` means the CLI did not dispatch **this pairing**. Nothing is queued. This result does not establish what happened to an earlier write. Inspect the original journal. If a permit was issued, recover by reading only.

If readiness stays blocked, preserve any operation ID and report the reason once without a question. Continue offline where possible. Never ask the user to switch apps, tabs or pages, close menus or stop reviewing. A `figma-hidden` or `window-minimized` result can block a new connection. A `background-plugin-unconfirmed` result means the Pair command may already have run. Check local status before doing anything else. Never force another launch or loop through setup, pairing or verification.

### Automatic recovery

Desktop prepares the bridge before opening the plugin menu. A keyed startup can make up to two more attempts when the native helper confirms it never attempted the final Pair action. Each attempt checks the file again. A staged entry must still be intact and unclaimed. If Pair delivery is uncertain (`dispatch-interrupted`), check the resident and the journal. Never launch it a second time to find out.

A dropped observation before authorization can be repeated from fresh evidence. After submission the CLI checks the journal for an issued permit. Eligible connection losses allow up to two read-only checks of that operation. Chrome also requires the original workspace and verified, unfocused editor instance. If verification succeeds, the result includes `recovery.mode: "read-only"` and `recovery.replayed: false`. A stopped process cannot recover itself. Inspect the original operation from another CLI. A failed recovery leaves the original evidence intact. Never send the write again or switch tools to work around it.

## A promotion stopped before cloning

Creation, revision and promotion capture their required evidence before the short execution window begins. It checks the pinned layers, links, ownership and page order again at commit. Only a writer that has yet to create a page, attempt a setter or clone a frame can return its unused permit on the authenticated task channel. A separate read must match the original evidence before the CLI can report `not-executed`.

For an older Chrome promotion to an existing page, recovery requires a recorded terminal refusal at the pre-clone check after permit expiry, an earlier read matching the entire baseline and an independent read from a different editor instance. A timeout, an empty read or a lost reply alone leaves the hold in place. Keep the original journal intact.

An unavailable observer can leave an earlier valid receipt in force. Look for `observation: unavailable` and check the target again before editing it. A prior contradiction or an unverified first write still requires resolution. Successful rechecks pin their own evidence. A missing permit with surviving write evidence blocks the affected file.

## Reading the verification record

Inspect the outcomes for execution, structure, rendering, protection, the latest observation and the restriction on further work. A recovered interruption remains in history. The current verdict takes precedence. A later verified revision can have a localized conflict when a fresh read proves a change inside the draft and still matches every protected reference, unaffected frame, layer identity and parent. A new proposal must prove independence. An unknown outcome, an incomplete first verification or conflicting protected evidence keeps the file on hold.

The observer accepts a continuous sequence of verified appends to one destination across different drafts in the same bound file. The old destination must exactly match the next starting state, including tags, native layers and pixels. A gap, a foreign edit or an unverified append breaks the chain. An older operation can direct you to its latest successor without rerunning the old write. An unrelated page title can change between sessions on a bound file. The page IDs, order and names of dependencies stay pinned.

## Checking an earlier edit

Suppose two approved revisions moved a label first to x = 2 and then to x = 3. Checking the first position against the current design would flag an intentional change. When the verified captures connect exactly, `reconcile` and `revise --verify` return `superseded` with exit code 2, the newer operation ID in `supersededBy` and a read-only command in `next`. Run that command to verify the current result. The original receipt stays intact. The redirect records no new observation and issues no permit.

The same check covers successive promotions from the same draft to the same destination. Each verified result must match the next starting capture, including layers, renders, references and prior copies. The active page, selection and camera may differ between independently verified operations.

An older CLI may already have recorded a mismatch. Check `status` and follow the successor command if one is shown. A fresh successful check of the linked result can clear that hold. `inspect` keeps the original `latestAttempt` and identifies the successful check in `resolvedBy`. Missing evidence, unrelated writes and unexplained changes cannot clear a hold.

## Render review

An acknowledged promotion with `execution: confirmed`, `rendering: review-required` stays in the attention list. Two independent observations established the same copy, placement and protected artwork, with a repeatable visual mismatch outside the tolerance. Keep the copy available for inspection. Never resend the promotion.

With `restriction: affected-designs`, an unrelated proposal can proceed after normal preflight. The original draft, further appends to the disputed destination and references to the affected trees remain restricted. A pinned sibling on the same page can be used. Unknown outcomes, damaged evidence, conflicting observations and later failed rechecks still block writes. For an earlier `copy-pixels-mismatch`, run `creative-figma reconcile --operation "$ID"` on the original binding. A fresh observer checks the existing copy without issuing a permit.

## Viewport changes

For a managed document resident, ordinary navigation does not change the file, page IDs or layers the agent was asked to edit. The CLI never moves the canvas back. It compares the captured design separately from the observed page, selection, zoom, center and visible bounds. Changes to protected content or provenance can still block the operation.

For a revision or promotion, the writer records its final measurement in `writer-view.json` before acknowledging the change. A document resident reports `viewChangedDuringWrite` when that measurement differs from the starting view. If the acknowledgment is missing, `viewDuringWriteUnknown` records that the writer could not establish what happened to the view. The observer still has to verify the design independently. Neither flag identifies who moved the view.

Other execution paths and older records retain stricter view checks. A change during a task can interrupt it. If the view differs at the first independent check, these records need both the acknowledgment and the matching measurement bound to the original proposal, permit, result and starting view.

The comparison between the initial view and the independent capture reports `pageChangedSinceWrite` for another page or `selectionChangedSinceWrite` and `viewportChangedSinceWrite` for changes on the same page. After verification, `viewportBaseline` can name the original verified capture. A later check must reproduce the same protected layers, provenance and native renders. Each capture keeps its actual view.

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

For managed Desktop recovery, run `reconcile` with the original operation ID and trusted `--background-key`. The CLI can start a fresh resident when the original worker is gone. For an explicit session, pair to the original document and use that session for read-only reconciliation. Never replay an edit to test whether it landed.

## Reconcile with the editor

```sh
creative-figma reconcile --operation "$OPERATION_ID"
```

This step requires the original Design file. The plain command can reuse a matching Desktop resident or the verified Chrome owner. A new Desktop connection without a key requires [interactive pairing](local.md#establish-identity). For a check without a pairing prompt on Desktop, choose the command for your connection.

| Connection | Read-only command |
| --- | --- |
| Original author or attached resident | `creative-figma reconcile --operation "$OPERATION_ID" --session "$SESSION"` |
| Managed Desktop connection with the trusted file key | `creative-figma reconcile --operation "$OPERATION_ID" --background-key "$KEY"` |

Use only one connection option. For a routine review of a known draft, `creative-figma review --operation "$EXPLORATION" --background-key "$KEY"` also checks the key privately. For a revision use `creative-figma revise --verify "$REVISION" --background-key "$KEY"`. Use `reconcile` after a lost reply so the CLI can look for the original operation’s proof.

The CLI chooses the reader from the journal. It sends no recipe or write grant. For each observation it stores a new local attempt and any new evidence separately. A [superseded result](#checking-an-earlier-edit) points to the current operation before observation. The interrupted operation retains its original reason and acknowledgment state.

| Operation | What the fresh observer checks |
| --- | --- |
| [Exploration](explore.md) | Draft identity, frame IDs, order, layers, renders, reference and index. Without a writer receipt, the observer also requires a matching Desktop marker or browser proof for exactly one draft. |
| [Revision](revise.md) | The requested changes, previous capture, surrounding layers and native renders. For a [coordinated correction](revise.md#coordinate-a-layout-correction), a partial observation lists each assignment as applied, untouched or ambiguous. Never infer that the list was atomic. |
| [Promotion](promote.md) | The approved copies, their order and destination, source frames and previous entries. |

New Desktop drawings record a correlation ID with the local permit. The writer stamps the new page with that ID, its operation ID, page ID and logical frame IDs only after the recipe and its structural checks finish. A partial page can carry an operation tag without a completion marker. The observer refuses to adopt an unmarked page, a duplicate, an unexpected order or a mismatched ID. This marker is neither proof of file identity nor a snapshot of every layer. Inspect the freshly captured design before making any later change.

If an older draw has neither a writer receipt nor a completion marker, automatic positive recovery is unavailable. `draft-not-found` describes one observation. Even repeated empty observations cannot exclude a late arrival or a transient change. Keep the operation unresolved.

A verified change or confirmed non-execution exits **0**. Check the status before reporting a copy. An inconclusive observation returns JSON and exits **2**. An invalid command, unissued operation or invalid journal exits **1**. A contradictory observation returns to the attention list without erasing prior verification. All proof is local to the observed scope and time.

## Authorization recovery

An automatic Desktop command borrows one attachment. If its client exits unexpectedly, the next status or attach check can release the abandoned handle once the active task settles. An explicit session, a live client and any unverified write keep their protections. A lost keyed read can retry once after a transport failure. A lost write reply can only trigger observation. Inspect the original operation before proceeding.

Run `creative-figma auth status` in the original private home. For new writes, `inspect` and `history` retain the authorization mode used when the operation started. A later change of mode does not change that history or cancel an issued permit.

If `authorization-busy` persists after a crash, keep automatic work paused. After confirming no policy change is running, the operator can remove the empty `authorization.lock` directory in that home. Use `creative-figma auth revoke` to restore Manual mode, including after `invalid-authorization`. Keep `authorization.json` in place. Removing the file would select the default mode. Inspect any pending write before continuing.

## A disputed painted edge on a derived page

For a confirmed creation with a small discrepancy confined to translated painted bounds, the CLI can make a second independent read. Both captures must agree in full. The journal checks both hashes and reconstructs the derivation against its original sources. Exact structure and a localized paint discrepancy result in `created-unverified` with `restriction: affected-designs`. That page and its inputs cannot be used for further work until the discrepancy is resolved. The page can establish its place in the document history. It cannot stand in for a verified draft.

Other proposals must prove independence and still pass their usual live checks. Unknown execution, changing observations, missing evidence, incorrect layout, altered paths or changed styles keep the document hold. Use read-only reconciliation for the existing operation. Never repeat creation to clear a hold.
