# Add designs to a page

[Desktop setup](local.md) · [Chrome setup](browser.md) · [Last Light brief](../examples/last-light.md) · [Example recipe](../examples/last-light/posters.mjs)

For an existing design, [revise](revise.md) its layers in place. For additional screens, use a trusted recipe with the existing page ID from the file index or verified `context`. Multiple batches can share the page. Keep each operation ID for later edits. The CLI supports one local operator and one operation at a time.

```sh
creative-figma explore --title "$TITLE" --destination "$PAGE_ID" --recipe ./another-screen.mjs
# Review preview.imagePath and set PRINT to handoff.print.
creative-figma apply --operation "$ID" --recipe ./another-screen.mjs --print "$PRINT"
```

The default drawing path uses [CAPE Render](cape.md). For a native-only recipe add `--native-only` to `explore` and omit `--print` on apply. Set `ID` from the proposal. For keyed Desktop use the same `--background-key "$KEY"` on each live command. Use optional sources to reference or derive from earlier work on this or another page. A source-free addition requires no blank file. The CLI checks page identity, root order and original layer trees. Only new frames and their component roots are added. A batch that would overlap earlier artwork shifts together to the right with an 80 px gap. A fresh reader checks the result without selecting the page.

For an addition to a shared page, the independent reader transfers the new draft separately from the existing page evidence. The draft has its own 30 MiB limit. The existing page and references share a 160 MiB limit with 4 MiB reserved before authorization. Each transfer belongs to one observation. Missing evidence cannot confirm a write. Recover an interrupted operation by reading its original result.

When the brief asks for a separate page, use `--page NEW` with a reference or an explicit `--blank` in an empty single-page file. Never pair either option with `--destination`. A refusal or unsupported revision never requests a new page.

## Prepare a proposal

For the shortest path, use [the document resident](first-session.md#prepare-a-first-proposal) with `--blank`, `--from-node ID` or [`--sources ID,ID`](sources.md). The last option supports nested layers on different pages of one file. Add [`--derive`](derive.md) for native copies of the selected pieces. You can supply `--recipe last-light` from any directory. The explicit receipt path below accepts either a top-level layers receipt or one ordered sources receipt.

From the package root, follow the [Desktop pairing guide](local.md#establish-identity) or [Chrome guide](browser.md#read-and-prepare). Obtain an index and a layer snapshot of a top-level reference on the same reader. In Chrome, `pair` returns the index directly. Skip the line containing `--pair-code`. For example, if the index shows the reference has ID `1:2`, the sequence is

```sh
creative-figma pair --title "Last Light"
creative-figma read --title "Last Light" --pair-code -
creative-figma read 1:2 --title "Last Light" --scope layers
creative-figma end-reads
```

Use the two receipt IDs printed by these reads as `INDEX_ID` and `LAYERS_ID` below. A preview stores the intended change locally. It leaves the editor untouched.

```sh
creative-figma explore --title "Last Light" --destination "$PAGE_ID" \
  --index "$INDEX_ID" --reference "$LAYERS_ID" \
  --recipe examples/last-light/posters.mjs
```

The output includes a fresh operation ID, target title, proposed page, hashes of the reference, index and recipe, recipe options and a 15-minute deadline. Inspect the actual code, the intended file and the proposed effects. A title and the same reference bytes can occur in multiple files. Pair only with the intended active instance. If identity is uncertain, stop.

## Authorize and draw

Use `creative-figma apply --operation "$OPERATION_ID" --recipe last-light` for the bundled example. For a custom recipe supply the same trusted file. Autonomous is the default. A file scope also permits new drawings in that file. Page and session scopes exclude new pages drawn by a recipe. In Manual, the operator uses [`approve` in a private terminal](first-session.md#authorize-one-change).

Desktop checks the recipe without running it. Use `--background-key "$KEY"` on the live proposal and its follow-ups. A matching [managed resident](local.md#resident-bridge) accepts successive recipes in the same document without opening the plugin menu again. The host checks the recipe hash, live target, reference and destination before issuing a short-lived permit. A fresh observer task on that connection verifies the result without access to the grant. Chrome handles pairing through its dedicated owner.

### Trusted hosts

For an independent decision on each write, a trusted Node.js host can call [`runReadyWrite(root, job, runtime, ask)`](../src/ready-write.mjs).

- `root` is the private home containing the prepared proposal.
- `job` contains `operation` and, for a drawing, the resolved `recipe` path. Add `backgroundKey` for hands-off Desktop pairing or `session` for an explicitly attached author running a revision or promotion. Omit both for manual pairing.
- `runtime` supplies a cancellation `signal`. Desktop also uses the trusted desktop `driver` and the private `codeFromEditor` pairing prompt. A browser home uses its owner. Omit `backgroundKey` and never supply a browser driver.
- The asynchronous `ask(ready, signal)` callback runs only after live preflight. Its `ready` object has the fields shown inside `approvalRequired` below. Check them against the proposal under review. Present the exact effects, target, expiry, digest and any trusted code for an independent decision. Close the prompt on cancellation or expiry. Reject a decline. Only after confirmation return the two-field approval object below.

The coordinator rechecks the proposal and live state before issuing a permit and returns the verification result. Hosts that previously supplied a grant object directly to a cold writer must move their approval request into `ask`. An author session requires a separate preflight proof tied to the operation. The coordinator handles that exchange.

#### CLI clients using file descriptor 3

Start one of the following commands with a **private pipe or socket** inherited as file descriptor 3. Leave it open and empty. Preloaded grant files and early answers are unsupported.

```sh
creative-figma explore --apply "$OPERATION_ID" --recipe examples/last-light/posters.mjs
creative-figma revise --apply "$REVISION_ID"
creative-figma promote --apply "$PROMOTION_ID"
```

For a paired author or attached resident, add `--session "$SESSION"` to the revision or promotion command. The worker checks the live target in the existing plugin. With manual pairing, answer each `pairingRequired` message on stderr with one code line on stdin. Keep that stream available for the observer.

Wait for this JSON line on **stderr** before requesting an independent decision. The example shows a Desktop exploration. Check the actual operation, action, full digest, fresh timestamp and readiness flags. A launch or preflight failure can end the process without this message.

```json
{"approvalRequired":{"operation":"<operation UUID>","action":"explore","digest":"<full digest>","verifiedAt":"<ISO timestamp>","desktopReleased":true,"writeAuthority":false}}
```

Chrome replaces `desktopReleased` with `backend: "browser"`, `browserVerified: true` and the exact plan `binding`. Require `writeAuthority: false`. Match the target, expiry and effect to the proposal. Present every change, protected state and collaborator visibility from the full reviewed plan.

On approval, write exactly one UTF-8 JSON object under 512 bytes to **file descriptor 3** and close the writing end so the CLI receives EOF. Send the full digest. On **Windows**, also echo the fresh `approvalRequired.challenge` as a third field named `challenge`. This additional field applies only to the Windows pipe protocol. On refusal, close the channel without sending approval.

```json
{"operation":"<operation UUID>","approve":"<full digest>"}
```

Keep the decision outside the proposing agent's control. Never turn preview or readiness output directly into a grant. No reader socket can submit a recipe or authorize a write. A process controlling the same account can forge input or modify the checkout. Trust the account, local installation and controlling process.

## Write a recipe

Export one self-contained async function from a UTF-8 JavaScript file up to 1 MiB. Put helper functions inside the recipe. There is no npm loader. Use the supplied API to work with editable native layers.

On managed Desktop with a file key and in [Chrome document mode](browser.md#several-recipes-in-the-same-editor), the private host runs each draw in a fresh QuickJS WebAssembly environment. The paired Figma editor receives typed commands. It creates the actual layers and returns measurements to the recipe. For example, you can set a title, read `heading.width` and use that value to position another element. The design remains editable in Figma. Use only the supplied API and the handles for this draw. Avoid globals, direct document access and assumptions about the current selection.

Use `api.loadFontAsync` before editing text. You can create frames, components, text, vector paths, shapes, SVG nodes, images and native groups. Use `api.getNodeByIdAsync` for pinned sources and [`api.cloneIn`](derive.md) for native copies in a derivation. Property assignments are batched. Reading properties such as `width` asks Figma for a native value, so store measurements you reuse. Keep calculations and helpers inside the recipe.

An unsupported capability stops execution. The CLI never silently substitutes a different renderer or retries the write. If a permit was issued, check for partial changes with [read-only recovery](recovery.md) before considering another proposal. Standalone execution and Chrome outside document mode retain their existing paths.

```js
export async function draw(api, page, options, check) {
  await api.loadFontAsync({ family: 'Inter', style: 'Regular' })
  check()
  const frame = api.createFrame()
  frame.resize(720, 960)
  frame.name = 'Cover'
  const heading = api.createText()
  heading.name = 'Event title'
  frame.appendChild(heading)
  heading.fontName = { family: 'Inter', style: 'Regular' }
  heading.fontSize = 80
  heading.characters = options.title || 'Last Light'
  heading.x = 48
  heading.y = 64
  return [frame]
}
```

The second argument exposes the recipe’s own roots. In append mode, child indices are local to the new batch. The factory helpers immediately move new nodes there. Figma may first attach a node to the active page. Intermediate visibility is unknown. Use `check()` after asynchronous work and before drawing. Existing nodes obtained with `api.getNodeByIdAsync` have a read-only view. A component can create a new instance. The facade helps catch accidental edits. Native handles and the plugin environment remain powerful, so review trusted code before authorizing it.

Supply JSON data with `--options`. Return one to eight top-level frames in logical order. To test reversed stacking, implement the requested reversal in the recipe and pass `--options '{"reverse":true}'`. The host checks actual stacking separately from the returned list. The visual style and internal layer layout remain up to the author.

## Verify and recover

When appending to an existing page, the resident Desktop bridge reads the protected frames before approval. The writer compares a fresh capture against that evidence before it spends the proposal. It checks the live layers again when the permit arrives. A separate observer verifies the completed batch and the original frames afterward.

Large pages can take longer to check. The CLI uses completed frames and measured capture time to budget the remaining work within the existing phase limit. The permit still expires within ten seconds. A timeout alone never authorizes a retry or a change of destination.

The operation directory under the private home stores the plan and the milestones `started.json`, `issued.json` and `created.json`. Failed preflight and declined approval leave the proposal unspent. Once the CLI records `started.json`, the attempt is spent even if the next check refuses a permit. After `issued.json`, a lost reply can mean an unresolved write. Inspect the journal before any further drawing. Never repeat a write to obtain a missing receipt.

For a missing creation acknowledgment, use [read-only reconciliation](recovery.md). The observer checks a Desktop page marker or [private browser proof](recovery.md#browser-proof) against the local permit, then verifies the current draft. A successful recovery stores `recovered.json` separately and keeps `acknowledged: false`. No command recreates a missing writer receipt.

A confirmed creation with missing evidence reports `created-unverified`. Retry only its observer with

```sh
creative-figma review --operation "$OPERATION_ID"
```

Each successful review has its own private directory with `layers.json`, one PNG per frame and `verified.json`. Verification checks the measured reference, the index and the intended destination, draft membership, order, layer structure, text and instance evidence, PNG checksums and file readback. It does not prove aesthetic quality, absence of every possible intermediate edit, or cloud synchronization. Changes to the protected reference or page list can prevent a later review.

To [revise a single layer](revise.md), keep the exploration operation ID and the name of that specific `review-<uuid>` directory. Use the frame and layer IDs from its `layers.json`. A review identifies the proposed starting point. Each change uses a new proposal and permit.

If the reviewer wants a draft as it stands, use that same operation ID and review directory to [promote the chosen frames](promote.md). Each original stays on the draft page.
