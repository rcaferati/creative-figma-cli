# Chrome setup

[Overview](../README.md) · [Desktop setup](local.md) · [Operation contract](operations.md) · [Recovery](recovery.md)

**Use disposable Design files.** The CLI has been tested with Chrome on macOS and Windows x64. Cross-platform verification of a single build and review of rendering differences are still pending.

**Check persistence after an interruption.** In a macOS test, a verified edit was missing when the file reopened. Later tests covered different interruption points. Keep the private journal and [check the result after reopening](#recover-and-stop). The journal records what the editor showed locally. It cannot confirm a cloud save.

On macOS and Windows the dedicated profile requests background scheduling for timers and rendering. This can increase resource use. The graphics driver stays unchanged.

## Install in a separate home

Use Node.js 22.13 or later, npm and Google Chrome. The browser path needs no Figma Desktop, Swift, Accessibility access or bridge import. Install the CLI once. Set `CREATIVE_FIGMA_HOME` in each terminal you use for Chrome so the profile and journal stay separate from Desktop.

**macOS**

```sh
npm install -g creative-figma
export CREATIVE_FIGMA_HOME="$HOME/.creative-figma-chrome"
creative-figma guide
```

**Native Windows PowerShell**

```powershell
npm.cmd install -g creative-figma
$env:CREATIVE_FIGMA_HOME = Join-Path $env:LOCALAPPDATA 'Creative Figma Chrome'
creative-figma.cmd guide
```

The guide works offline and leaves Chrome closed. On Windows use `creative-figma.cmd` throughout. The CLI uses Windows PowerShell to check ownership and access rules. Choose a new absolute path on a fixed local drive, outside synchronized folders and junctions. Let setup create it. A shared directory or an unavailable permission check stops setup.

Keep the same installation, account and absolute `CREATIVE_FIGMA_HOME` in every terminal, including the operator's. Repeat the environment assignments in a fresh shell. Keep the Desktop home separate. The Chrome profile, sign-in data, local evidence and journal stay in this private home. Never copy credentials, publish the home or move receipts between backends.

## Bind one file

When you are ready to launch the dedicated Chrome profile, run `creative-figma setup --browser` on macOS or `creative-figma.cmd setup --browser` on Windows. This can take focus. Look for the **Creative Figma** setup tab. An initial request to sign in or choose a target can return exit **2** while the browser stays open.

Sign in personally in the adjacent Figma tab and open the disposable Design file. Wait for the editor URL to settle. Set `KEY` from `https://www.figma.com/design/KEY/…` and `TITLE` to the exact file title. Recents and the temporary `/design/new` URL cannot identify a file. Leave the editor in the background.

```sh
creative-figma setup --browser --file-key "$KEY" --title "$TITLE"
creative-figma browser status
creative-figma health --title "$TITLE" --file-key "$KEY"
```

The title is optional for setup. If the file is missing, the operator may use `creative-figma setup --browser --open --file-key "$KEY"` to open just that file during setup. Keep exactly one tab for the key. The owner checks the origin, key, tab and live execution context. A different file can have the same title. Only explicit setup can rebind after a reload, navigation or target switch.

### Work without Dock changes on macOS

For new work in an already open, configured Figma Desktop file, use the [Desktop bridge](local.md) in its own home. It does not start a browser. Keep existing jobs in their original workspace and backend.

For a quiet Chrome workflow, keep the dedicated owner running. Initial interactive setup and personal sign-in are separate steps and can show a Dock item. After signing in on Recents, leave that owner running without a Design file open. The next command creates a hidden editor in that same process. It also works with an existing background owner.

```sh
creative-figma browser status
creative-figma setup --browser --background --open --file-key "$KEY" --title "$TITLE" --json
```

The transition from sign-in to background only works before attaching an editor and with no Design tabs. It leaves Recents alone and locks this owner to hidden targets until shutdown. An ordinary Design tab never becomes a hidden target. Reuse a verified owner across CLI invocations. Avoid stopping it between jobs. Stopping the dedicated Chrome process can change its Dock indicator.

If Chrome is stopped, quiet setup returns `browser-standby-required` without launching a process, issuing a write or queuing work. Keep previews and receipts. Do not retry in visible mode. An operator who explicitly accepts Dock activity can start the previously signed-in profile with `setup --browser --background --allow-dock --open --file-key "$KEY" --title "$TITLE"`. That cold launch has no startup window, but macOS may still register Chrome in the Dock. Quiet mode never adds this option. Chrome keeps its normal credential storage.

For a missing editor, setup creates a hidden target in the dedicated profile. It confirms twice that the target has no window, is blank, hidden and unfocused. During loading only, Chrome emulates focus inside the hidden renderer so Figma can initialize a virtual 1440 × 960 canvas. Setup clears emulation and verifies the hidden, unfocused editor before use. The owner checks for a window and focus again on subsequent operations. It refuses ordinary tabs and never falls back to opening a window. Keep `--background` on subsequent setup calls for this owner. To change modes, finish pending reads and close the dedicated profile first. If sign-in has expired, use interactive setup separately. Reads and writes never launch a replacement browser.

Check `connected`, `signedIn`, `bound`, `ready` and the reported capabilities separately. A null sign-in result is inconclusive. Check `writeCapable` and `checkpointStorage: "private-browser-journal"` before considering a write. The local proof works independently of `capabilities.privateMarkers`. A successful health check grants no permission.

Ordinary commands reach the owner through a private Unix socket on macOS or an authenticated named pipe on Windows. Only the owner holds the Chrome debugging pipe. Never expose a debugging port, attach an everyday profile, change browser permissions, send input or move the user's view.

## Read and prepare

For one index use `creative-figma read --title "$TITLE" --file-key "$KEY" --once`. For repeated reads, run the first command below, then set `SESSION` to the receipt's `session` and `PAGE_ID` to `data.pageId`. The second command lists that page's layers. On a blank page, expect an empty `data.children` array.

```sh
creative-figma pair --persistent --title "$TITLE"
creative-figma read "$PAGE_ID" --scope children --title "$TITLE" --session "$SESSION"
creative-figma end-reads --session "$SESSION"
```

The owner handles pairing. Omit `--pair-code` and `--background-key`. Check the browser binding, instance and `browserVerified` on a persistent receipt. End the reader before starting a separate task. The [explicit receipt workflow](sources.md#discover-sources-while-already-paired) uses the index and ordered reference from the same session.

For the isolated proof, check that the only page is empty. Prepare the proposal with `creative-figma explore --title "$TITLE" --page "Drafts" --blank --recipe last-light`. Inspect `preview.imagePath`, then set `PRINT` to `handoff.print`. This records a plan locally. Set `ID` to `plan.operation`. Review the backend, file key and title, page, recipe bytes and options, protected artwork and view, operation ID, digest, expiry and collaborator visibility. Run `creative-figma apply --operation "$ID" --recipe last-light --print "$PRINT"` in Autonomous or a matching file scope. For a [manual decision](first-session.md#authorize-one-change), the operator uses `approve`. On Windows use `creative-figma.cmd`.

Recheck the result with `creative-figma review --operation "$ID"` from a fresh CLI. Inspect both ordered, editable posters, layer trees, fonts, component links, native PNGs and the preserved base page. After the operator reloads the dedicated editor between operations, rebind by the same key and repeat the read-only review. Check the same page and ordered frame IDs. A lookalike must fail verification. Each new drawing needs its own proposal and permit.

The same [source](sources.md), [derivation](derive.md), [revision](revise.md) and [promotion](promote.md) commands use the bound owner. Each write requires a fresh live check, one-use permit and automatic read-only verification. The owner can host an author or resident for a verified exploration without a foreground helper. Use `browserVerified: true` and `writeAuthority: false` for browser author readiness. A reconnect invalidates preflight. Reusable readers cannot run recipes. Trust the local account, installed package and approved code. A process controlling that account can alter files or supply input.

### Several recipes in the same editor

With a verified exploration in the bound file, opt into a document resident for the next round. Keep the same private home and Chrome owner. Set `SOURCE` to a verified layer ID. Use a new page name for each design.

```sh
creative-figma resident start --from "$ID" --document
# Save the returned resident UUID as RESIDENT. Check documentResident and browserVerified.
creative-figma explore --title "$TITLE" --destination "$PAGE_ID" --sources "$SOURCE" --recipe ./second.mjs
# Set SECOND to plan.operation. In Manual mode the operator uses approve.
creative-figma apply --operation "$SECOND" --recipe ./second.mjs
creative-figma review --operation "$ID"
creative-figma resident stop --resident "$RESIDENT"
```

Each recipe runs in a fresh local JavaScript environment. The editor receives scoped drawing commands and returns native values such as measured text widths. CLI processes can revisit earlier drafts by operation ID. A document resident has no standing write permission. Stop your detached resident before closing its browser owner. Desktop idle holds do not apply in Chrome.

## Font readiness

Browser health checks the editor connection. A document can still report missing fonts when a page first loads. The CLI checks the text in the requested layer trees before capturing a reference, exporting a render, or verifying a draft. Page indexes, child lists and plain text reads do not wait for fonts.

When Figma reports a missing font, the browser checks the same layers again after 250 ms, 500 ms, 1 s, 2 s, 4 s, then every 5 s until the budget runs out. The default is 30 seconds, shared across captures within one task. Ready layers add no delay. Changing the view, content or target invalidates the observation. A permit never gains extra time. The CLI does not install a font, replace a typeface on an existing layer or replay a write.

Set `CREATIVE_FIGMA_FONT_TIMEOUT_MS` to an integer from `0` to `30000` **before starting the browser owner**. Zero requests an immediate result and keeps font checks enabled. Use `creative-figma browser status` to see the active `fontTimeoutMs`. Changing the environment of a later CLI process leaves the running owner unchanged.

If availability does not recover, `browser-font-unavailable` reports `missingFonts.layers` (distinct affected text layers), `waitedMs`, `faces` and `truncated`. Faces are family and style pairs found on affected layers. On mixed text Figma can flag the entire node, so the list may include an available style. The list holds at most 12 pairs and excludes unsafe labels. A rejected native font load can happen before any layer exists. In that case, `failedFontLoad` identifies the requested family and style instead of a layer count.

For a read, check the affected styles in Figma and repeat only the observation. If the error has an operation ID, inspect the original journal first. After issuance, use read-only reconciliation as described below. A matching PNG alone cannot establish editable text.

## Recover and stop

The `browserObservation` field on a successful verification compares the live editor with the one that received the permit. A fresh CLI connected to the same browser can still report `issuing-editor`. A separate execution context reports `different-editor`. This can include a reload. Missing identity evidence reports `unknown`. None of these values certifies a server save.

If only the client lost its reply, keep Chrome running. Let the owner finish, then inspect and reconcile from a fresh CLI. For a restart check, reopen the same file by key and reconcile again. Compare the destination, mapped layers, exports and originals before accepting the result. A previous successful receipt is historical if the new observation disagrees.

On normal shutdown the owner allows up to five seconds of remaining background processing time after the last permit or completion. Reads and idle sessions add no delay. A forced termination can bypass this interval. Always preserve the journal and verify after an interruption.

Start with `creative-figma status` and `creative-figma inspect --operation "$ID"` offline. If a permit was issued, preserve the home and stop further writes. Once the writer has stopped, use `creative-figma reconcile --operation "$ID"` on the original file. A missing or contradictory [browser proof](recovery.md#browser-proof) or an empty first read leaves the result uncertain. Never replay the write.

| Observation | Next safe action |
| --- | --- |
| Chrome missing | Check the installation or set `CREATIVE_FIGMA_CHROME` to its trusted absolute executable path. Run setup explicitly. |
| Sign-in or target missing, duplicate tabs, changed context | Have the operator restore one signed-in Design tab and rerun setup with the original key. Check health before another observation. |
| Active editor, missing API or checkpoint capability | Pause CLI work. Leave the user's view alone. Inspect the journal for a partial effect. Resume only when health confirms a matching background editor and the required capabilities. |
| `browser-font-unavailable` | Check [font readiness](#font-readiness). Inspect any issued operation and reconcile it read-only. |
| Owner stopped or outdated | Inspect outstanding operations. End old sessions, stop any outdated owner and rerun setup from the intended installation. Reconcile before further writes. |
| Busy or shutdown unconfirmed | Check active work and resident status. Preserve the profile. If necessary, the operator can close the dedicated window after saving. |

End only sessions you own. Use `creative-figma end-reads` for a short reader or add `--session "$SESSION"` for a persistent one. Use `creative-figma end-author --session "$SESSION"` for an author. Detaching leaves a resident running. Check `creative-figma resident status` and stop your idle resident with `creative-figma resident stop --resident "$RESIDENT"`. After saving all work in this profile, run **`creative-figma browser stop`**. It requests closure of the entire dedicated browser and leaves the profile and evidence on disk.
