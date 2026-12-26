# Figma Desktop bridge and sessions

[Overview](../README.md) · [Chrome setup and sessions](browser.md) · [Operation contract](operations.md) · [Last Light](../examples/last-light.md)

These instructions cover macOS Desktop only. For Chrome, use a separate private home and [bind the browser editor by file key](browser.md#bind-one-file). Skip Desktop registration, Accessibility and pairing codes.

The CLI supports one operator, one local bridge installation and one target Design file at a time. Other files may be open. On Desktop a live [`explore`](first-session.md#prepare-a-first-proposal) automatically starts a **resident**, a background worker that keeps one plugin paired to the document across CLI commands. The CLI reuses it for drawing, review, [revision](revise.md) and [promotion](promote.md). Each write requires its own permit. A fresh read-only task verifies the result in the same plugin.

Use a [read-only session](#persistent-read-only-sessions) for observation alone or an [explicit author session](#author-sessions) when you need a session UUID for an existing exploration. Only one worker can own the bridge at a time. The normal design workflow handles pairing automatically.

The native helper requires macOS, Swift command line tools, an existing Accessibility grant and the English desktop menus. The CLI requires Node.js 22.13 or later.

## One-time setup

1. After [installation](../README.md#install-and-run-the-guide), grant the app running the CLI access in **System Settings → Privacy & Security → Accessibility**. In Figma Desktop, leave **Plugins → Development → Hot reload plugin** off.
2. For initial setup, open a uniquely named Design file in Figma’s main window. Run setup from a terminal with the file selected, Figma visible in the background and the Mac unlocked. Setup needs an unminimized window without an open menu or dialog.
3. Run `creative-figma setup`, or `./bin/creative-figma setup` from a checkout. Setup discovers the selected title, creates missing bridge files and checks registration. If the bridge is missing, setup tries once to import its manifest automatically. An existing registration goes straight to the read-only connection check.
4. Only the one-time import may bring Figma to the front. Let the helper finish. It tries to return to your previous app when safe. To skip the picker or [recover from an interrupted import](#manual-import-and-recovery), use `creative-figma setup --manual`.

The default home is `~/.creative-figma`. To isolate the installation, set `CREATIVE_FIGMA_HOME` to an absolute, owner-only directory outside the checkout before setup. Use the same home for subsequent commands.

Setup uses the discovered title only for this check. It exports no design content, starts no paired reader and grants no permissions. Reads, edits and verification never activate Figma. The helper never uses the pointer or sends keystrokes.

If setup reports `pairingRequired`, it still needs to bind an editor instance for live work. For a [first proposal](first-session.md#prepare-a-first-proposal), use `explore` directly. Supply a [trusted file key](#background-pairing) for automatic pairing or answer the private terminal prompt once. The resident stays paired after the proposal. Use [`pair`](#establish-identity) only for a separate reader. End your own reader with `creative-figma end-reads` before starting a design workflow.

For scripts, `--json` changes only the output format. Automatic import is still the default. To choose another window’s selected tab, supply its exact title or an explicit [configuration file](#inspect-a-target). The examples below use synthetic values.

```sh
creative-figma setup --json
creative-figma setup --manual --json
creative-figma setup --title "Last Light" --file-key SampleKey --json
creative-figma setup --config /path/to/target.json --json
```

Setup exits with **0** after a successful probe, **2** when a step remains and **1** on error. Follow the reported step and rerun setup. For separate checks, `init` prepares only the bridge and `health` checks prerequisites without dispatching the plugin. Health exits with **2** if incomplete, including when no target was supplied.

### Manual import and recovery

An interrupted import may have registered the bridge even if confirmation was lost. Check before importing again to avoid a duplicate.

1. If the setup picker is still open, the operator can cancel it. Run `creative-figma setup --manual` with the same target options to check registration and the connection without importing again. A successful check completes setup.
2. Resolve conflicts separately. One **Creative Figma Bridge** entry under **Plugins → Development** should list **Read only** then **Pair**. A matching name alone cannot confirm the manifest path.
3. Only if the bridge is absent and the check reports `bridge-registration-required`, choose **Plugins → Development → Import plugin from manifest** in Figma Desktop. Select the printed `bridge/manifest.json` once. For a hidden folder, use **Go to Folder** in the picker.
4. Keep **Hot reload plugin** off. Verify the connection with `creative-figma setup --manual`.

### How automatic import works

The helper waits for a recognizable manifest dialog in the selected editor. It supports list and table layouts with verifiable local file URLs. It rechecks the selected row and bridge files before submitting. An existing registration skips the picker. A successful setup also requires a read-only response from the bridge.

To reach the hidden installation folder, the helper can create a temporary Finder alias named `! Creative Figma Bridge <UUID>` in your Mac home folder. It checks the alias identity and destination before cleanup. After an interruption, remove a leftover alias only if you have confirmed it points to the bridge folder.

## Establish identity

A new connection requires an unambiguous selected tab in an inactive, unminimized window. Ordinary title-based launches can use a secondary window on the current Space. The launcher pins the main and focused window and checks the selected tab in the target window. It rejects duplicate titles or tabs across the windows it can observe, including the main window when macOS omits it from the visible list. [Keyed background pairing](#background-pairing) uses the main window. Once paired, a resident can serve the same document while you work elsewhere.

```sh
creative-figma health --title "Last Light" --file-key SampleKey
creative-figma probe --title "Last Light" --file-key SampleKey
```

Keyed health checks consult the matching resident first. This passive check cannot verify identity or authorize a change. A keyed probe can challenge an existing author without exporting any content or launching a second plugin. For a cold connection, health inspects the desktop without opening a menu. A cold editor can report `reportingRequired`. During a normal launch the helper may temporarily enable the editor's Accessibility reporting if it was known to be off. It restores that setting on normal completion or cancellation and reports a failed restoration. A forced process exit can prevent cleanup.

Probe dispatches the read-only plugin and returns signal status without exporting a layer, title, URL, file key or image. A supplied key must match the plugin or the desktop document URL. A contradictory signal blocks the operation. The helper pins an observed key while it is running. A title locates a tab only. Figma [limits access to the plugin file key](https://developers.figma.com/docs/plugins/api/figma/#filekey), and some windows expose no document URL.

For interactive Desktop pairing on a live proposal or recovery command, omit `--background-key`. At the CLI prompt, the operator confirms the intended document and enters the notification’s eight digits in a private terminal. Press Return. Keep codes out of chat, shell arguments and logs.

For a **separate reader** without a verifiable key, use the following commands. Enter the code at the second command. Here the dash reads from standard input until EOF, so press Return then Control-D.

```sh
creative-figma pair --title "Last Light"
creative-figma read --title "Last Light" --pair-code -
creative-figma read 1:2 --scope text --title "Last Light"
creative-figma end-reads
```

The code expires after 60 seconds. The initial read consumes it. An incorrect code ends the session. Pairing identifies only the running instance that displayed the code. It cannot carry file identity across launches. If the notification is obscured, stop the reader or let it expire. Do not guess a code or fall back to the title.

## Background pairing

For a live Desktop proposal, supply the alphanumeric key from the intended Figma URL after `/design/` or `/file/`. Set `TITLE` to the exact tab title. File keys in command arguments can appear in shell history and process listings.

```sh
creative-figma explore --title "$TITLE" --page "Drafts" --blank --recipe last-light --background-key "$KEY"
creative-figma resident status
```

The example requires an empty, single-page file. The CLI pairs privately using the selected tab, top-level editor URL and a fresh notification in the same editor. It releases the native helper, captures the index and saves a local proposal. No design changes occur during pairing. Without a key, the operator can choose interactive pairing at launch and enter the code at the private prompt. A failed keyed attempt never authorizes a fallback to a title alone.

Set `ID` to `plan.operation`. In [Autonomous or a matching file scope](first-session.md#choose-an-authorization-mode), apply the proposal and inspect the result. In Manual the operator uses `approve` in place of `apply`.

```sh
creative-figma apply --operation "$ID" --recipe last-light --background-key "$KEY"
creative-figma inspect --operation "$ID"
```

The CLI attaches to the matching resident, checks the live target before authorization and checks again before issuing a single-use permit. Verification runs automatically as a fresh read-only task in the paired plugin. It receives no write grant. The CLI detaches after the command. Keep the file and plugin open to reuse the connection.

| Task | Desktop option |
| --- | --- |
| Live `explore`, `apply`, operator `approve`, `promote`, `review`, `revise --verify`, `reconcile` | Supply the same `--background-key "$KEY"` for keyed pairing and reuse. |
| Scoped `read` on a matching keyed resident | Use the exact `--title "$TITLE" --file-key "$KEY"`. |
| Local `revise` proposal, `inspect`, `context`, `focus` or `explore --index … --reference …` | Omit pairing flags. |
| Follow-up tasks in an explicit [author session](#author-sessions) | Use `--session "$SESSION"` alone on commands supporting it. |

A resident can read the original pages by ID while a different page is active. You can work in another application, tab or Space between tasks. Each task checks the current page, selection and viewport for changes while it runs. After repeated navigation interrupts a read, the resident can stay connected for verification once the view settles. The CLI never restores your view. See [verification after a page change](#verification-after-a-page-change).

### When a new connection is needed

A fresh keyed launch needs Figma already running with the file selected in its inactive, unminimized main window and the bridge registered. Starting from another Space remains experimental. The native menu can accept a Pair action without the plugin completing its handshake. A resident that is already paired avoids this launch.

If startup stays blocked, check once with `creative-figma health --title "$TITLE" --background-key "$KEY"`. Health observes the editor without starting a plugin. `ready` indicates preflight only. If `reportingRequired` is true, the launcher can request temporary Accessibility reporting. On the current Space it waits up to 12 seconds for two observations of a closed, actionable Main menu. It still verifies the selected tab and editor key before dispatch.

The helper observes a busy menu for up to two seconds. If a launch stops before dispatch, it can close only the same menu it opened and still recognizes as expanded in the pinned editor. A pre-existing or replaced menu stays untouched. Keyed resident and reader launches can retry brief `figma-foreground`, `menu-busy` or `editor-not-ready` blocks twice before arming. No command is sent twice to force a handshake.

A hidden app (`figma-hidden`), minimized window (`window-minimized`), ambiguous target or missing editor key can block launch. `background-plugin-unconfirmed` means the Pair action did not yield a confirmed connection. Preserve the reason and any operation ID, inspect the journal and continue offline where possible. Leave the operator's windows, menus, tabs and Spaces alone.

### Verification after a page change

A revision or promotion can report `pageChangedSinceWrite: true` when another page is active at observation. The first verification requires a matching writer acknowledgment and final view evidence if the page changed. On the original page it requires the original selection and camera. A later check can report `viewportChangedSinceWrite: true` against a verified baseline if the protected data and renders still match. The selection must still match on the original page. If the evidence is insufficient, preserve the operation and follow [read-only recovery](recovery.md#viewport-changes). Never replay a write or move the view to clear a failure.

## Persistent read-only sessions

Use this optional mode for a separate reader when no resident or author owns the bridge. With a trusted key, `creative-figma pair --persistent --title "$TITLE" --background-key "$KEY"` returns the first index directly. Check `backgroundPaired: true` and `desktopReleased: true`. For interactive pairing, enter the code at the second command in a private terminal, then press Return and Control-D.

```sh
creative-figma pair --title "Last Light" --persistent
creative-figma read --title "Last Light" --pair-code -
```

Check the first receipt for `reader: "persistent"` and `desktopReleased: true`. The launcher has completed its final context check, restored temporary reporting and exited. Keep the file and plugin open. Set `SESSION` to the receipt's `session` UUID and use the same title on each request.

```sh
creative-figma read 1:2 --scope text --title "Last Light" --session "$SESSION"
creative-figma read 1:2 --scope render --title "Last Light" --session "$SESSION"
creative-figma end-reads --session "$SESSION"
```

Each request goes to the original paired instance over the private local reader. A stale session fails without a desktop launch. The plugin pins the document identity throughout the session. Page, selection and zoom can change between Desktop reads. Changes during a read, unloading the plugin or losing the connection can end the session. Re-pair explicitly after checking the target. The UUID selects a session within the local account. It grants no write authority.

The session accepts up to 4,096 reads including the initial read. A successful read renews the 30-minute idle limit within an eight-hour admission window from handoff. An already admitted read may finish later. The reader occupies the bridge exclusively. End it before launching a different reader, resident or author. If you lose the UUID, bare `end-reads` stops the current idle reader for this installation. Use the scoped command during normal work. See [connection recovery](#connection-recovery) if the worker becomes unreachable.

## Author sessions

For normal review, revision and promotion, keep using the [managed resident](#resident-bridge). An explicit `author` session is useful when the operator wants a stable session UUID for one verified exploration. It requires its own proposal, live checks and permit per write. This explicit session cannot run a drawing recipe.

### Pair once

Use the same private home. If you already hold an author session, use its UUID. For an [explicit resident](#explicit-resident-controls), attach to the existing worker. Start a separate author only when the bridge is free. Set `EXPLORATION` to the original verified `explore` operation ID.

```sh
creative-figma author --from "$EXPLORATION" --background-key "$KEY"
```

For interactive pairing, omit `--background-key` and enter the editor's eight digits at the private terminal prompt. Check the title, exploration ID, draft page ID, `desktopReleased: true` and `writeAuthority: false`. A keyed launch also reports `backgroundPaired: true`. Keep this process, file and plugin open. The helper has exited. A separate `author` process keeps checking the view captured at pairing. A resident checks the view afresh for each task.

### Propose and verify one edit

In a second terminal with the same private home, set `SESSION` to the returned `session` UUID. Run one command at a time. Refresh the draft review, then read its local context.

```sh
creative-figma review --operation "$EXPLORATION" --session "$SESSION"
creative-figma context --operation "$EXPLORATION"
```

Set `BASELINE` to the returned `baseline`, `FRAME` to a frame's `id` and `NODE` to a layer's `id` in that frame's `editable` list. This example proposes changing an eligible layer's opacity to 80%.

```sh
creative-figma revise --from "$EXPLORATION" --baseline "$BASELINE" --frame "$FRAME" \
  --node "$NODE" --property opacity --value 0.8 --session "$SESSION"
```

Set `REVISION` to the new proposal's `plan.operation`. For automatic writes use Autonomous or an operator-configured scope for this exact session. A Desktop file or page scope uses the [keyed workflow](#background-pairing). In Manual the operator reviews the proposal and uses `approve` in place of `apply`.

```sh
creative-figma apply --operation "$REVISION" --session "$SESSION"
```

The worker runs a fresh read-only check against the proposal before authorization. It checks again after the decision and before issuing a permit. A different task or a reconnect invalidates the first check. The final read-only verification runs in the same plugin instance with no write grant. This also applies to an attached resident. Local verification cannot prove cloud synchronization.

Use `--session` alone for the existing connection. It cannot be combined with `--background-key` or a drawing recipe. Pairing the author with a background key at startup leaves the same authorization settings in force.

For another edit, refresh the exploration review and context again. To [promote](promote.md) a verified revision, use the revision ID and its `after-…` baseline from `context`. Add `--session "$SESSION"` to the promotion proposal and to `apply` or `approve` with the new promotion ID.

### Recover and close

If a reply goes missing, inspect the operation locally with `creative-figma inspect --operation "$ID"`. Never repeat the write. If a permit was issued and no writer is active, use `creative-figma reconcile --operation "$ID" --session "$SESSION"` for a fresh read. A worker with an unresolved write allows only reconciliation of that operation or shutdown. If the session has ended, follow the [recovery guide](recovery.md) for a separately paired check.

```sh
creative-figma end-author --session "$SESSION"
```

The explicit author process owns the bridge exclusively. Successful reviews, proposals and verified operations refresh a 30-minute idle limit within an eight-hour session. The 15-minute proposal expiry and short permit window still apply to each write.

## Resident bridge

### Automatic management

After a live Desktop `explore`, `creative-figma resident status` reports `managed: true`, the `resident` UUID, the original exploration ID in `from`, the connection state, attachment status and deadlines. The draft `pageId` is available once creation has been verified. Status reports the last successful proof. Only a fresh challenge confirms the plugin can accept work now.

Use the same private home and the [same target options](#background-pairing) across commands. The CLI checks the target, challenges the original plugin, validates the plan and checks the journal before handing a command a short-lived session. The session ends when that command detaches. The paired worker stays available for up to eight hours from handoff. No login service is installed.

The worker handles one exploration and its follow-up operations. A new live exploration needs a fresh pairing to stage its trusted recipe. The CLI can replace its own detached managed resident after matching the title and key, confirming that no writes remain unresolved and checking readiness for a fresh launch. It refuses to replace a busy, attached, mismatched or explicitly started worker. Leave an unfamiliar connection alone.

If a keyed attachment fails transiently before a design task starts and the owner is gone, the CLI can try one fresh pairing. A scoped `read` cannot replace a lost resident this way. After an issued write loses its reply, the keyed workflow can make up to two automatic **read-only** reconciliation attempts for eligible interruptions. Check `creative-figma inspect --operation "$ID"` for saved results before further work. If the write remains uncertain, use [recovery](recovery.md). No attachment or recovery repeats the write.

### Explicit resident controls

For manual control of a detached worker on a verified exploration, start one only when the bridge is free. A managed resident already handles attachment and detachment for normal commands.

1. Set `EXPLORATION` to the verified drawing operation ID. Check the selected editor with [background pairing](#background-pairing). Run the following once with a trusted file key. For manual pairing, omit `--background-key` and answer the private terminal prompt.

   ```sh
   creative-figma resident start --from "$EXPLORATION" --background-key "$KEY"
   ```

   Check the returned `from` and draft `pageId`. Expect `desktopReleased: true`, `attached: false`, `writeAuthority: false` and, with a key, `backgroundPaired: true`. Save the `resident` UUID as `RESIDENT`. The CLI exits after handing off to a detached local worker. Keep the plugin and document open.

2. In a fresh shell, restore the two IDs and private home. Check the existing resident before attaching.

   ```sh
   creative-figma resident status
   creative-figma resident attach --resident "$RESIDENT" --from "$EXPLORATION"
   ```

   Attach checks both IDs, challenges the original plugin, waits for a fresh poll and rechecks the local plan and pending writes. It returns a new `session` UUID. Save it as `SESSION`. If `verificationRequired` is true, inspect the journal and reconcile the outstanding operation read-only before continuing.

3. Use the [author workflow](#author-sessions) with this session. For example, review all drafts and then detach.

   ```sh
   creative-figma review --operation "$EXPLORATION" --session "$SESSION"
   creative-figma end-author --session "$SESSION"
   ```

   Detach invalidates that session immediately. Repeat step 2 for another session. An authorization scoped to the previous UUID cannot transfer to the new one. Each revision or promotion needs its own permit and a fresh read-only verification task. A missing write reply requires [recovery](recovery.md). Never replay a write. No drawing recipe or arbitrary script runs through this connection.

4. To release the bridge, stop only your own idle, detached worker using its exact resident ID. This also works for a managed resident.

   ```sh
   creative-figma resident stop --resident "$RESIDENT"
   ```

Only one session may attach at a time. Stop and a second attach refuse while a session is in use. If the attach reply is lost, check `resident status`. The session ID stays private. A lost attachment expires at `idleExpiresAt` after 30 idle minutes. Leave the worker alone until then. The worker can remain paired without a client for up to eight hours from the original handoff. No attachment extends that deadline.

The owner-only control socket is separate from the author socket. All clients under this OS account share the private home and trust boundary. `resident status`, `resident attach` and `resident stop` never launch Figma or select a tab. If the worker or plugin exits, or the original binding changes, inspect pending work before any fresh pairing.

### After a pause or sleep

Run `creative-figma resident status` once. Check the resident ID, exploration, page and original deadline. The first client command or returning plugin poll checks elapsed time even if macOS delayed the timer callback.

- If the resident is managed and detached, continue with the matching command. The CLI challenges the original plugin before handing it work.
- If you have an attached session, check it with `session-status` using its original UUID. A reconnect leaves the existing deadlines and authorization limits in force.
- For a detached, explicitly started resident, attach once using the original resident and exploration IDs. Discard the old session UUID. Check `verificationRequired` before doing anything else.
- If the resident has reached eight hours or the plugin is gone, inspect the journal. Follow [recovery after losing a resident](recovery.md#after-losing-a-resident) before starting a new pairing.

An unexpired resident can still lose its plugin connection during sleep. The worker cannot revive a closed Figma tab. A fresh attachment never renews a spent or expired write grant.

## Connection recovery

For a managed resident, start with `creative-figma resident status`. The following commands require the session UUID of a persistent reader or an explicitly held author session. Use the same private home.

```sh
creative-figma session-status --session "$SESSION"
creative-figma reconnect --session "$SESSION"
```

The first command asks the worker for its current connection state, completed reconnect count, idle deadline, hard deadline and remaining reads where applicable. The second waits for an ongoing recovery or deliberately drops the idle connection and requires a new authenticated request from the paired plugin. Use it to check a suspect connection. Normal operation needs no periodic commands. Neither command starts a desktop helper, reads a document, spends a read, extends a deadline or grants write permission.

The paired plugin automatically retries an interrupted idle request with bounded backoff. It checks the target on every attempt. A continuation credential lives only in the paired plugin and worker. Only a higher poll number can receive work. If Desktop resubmits the previous idle request after a dropped connection, the worker can ask once for a fresh poll. That duplicate cannot receive work, renew the lease or complete reconnection. `duplicatePolls` counts those requests. A reconnection never resends an operator grant, result or write permit.

| Observation | Next step |
| --- | --- |
| `connected` | Continue with a fresh read or review. |
| `renewing` or `reconnecting` | Let the next idle request arrive. Use the status command to check again. |
| Worker busy or a missing write reply | Inspect the operation ID. Once the writer has stopped, reconcile an uncertain write read-only. Never retry the write. |
| Expired resident session | Check `resident status`. Let the CLI attach for managed commands. For explicit control, reattach only to the original detached resident. |
| Expired standalone session, closed plugin, changed target, rejected proof or exhausted retries | Inspect pending work and confirm the intended file before a fresh pairing. |

The worker gives the plugin up to 30 seconds to return after a dropped idle stream. A worker exit, plugin restart or prolonged suspension can require fresh pairing. Restarting the author restores unresolved write checks from the journal. Reconnecting a reader preserves its read-only limits.

## Inspect a target

Use a key on every keyed command, or use a private configuration file. Nothing is loaded from the working directory automatically. This example is the entire configuration schema. The aliases and key are optional.

```json
{
  "title": "Last Light",
  "fileKey": "SampleKey",
  "aliases": { "poster": "1:2" }
}
```

```sh
creative-figma read --config /path/to/target.json
creative-figma read poster --config /path/to/target.json --scope text
creative-figma read poster --config /path/to/target.json --scope layers
creative-figma read poster --config /path/to/target.json --scope render
```

| Request | Returned evidence |
| --- | --- |
| No node | Page names and IDs, current page ID and its top-level children |
| Page ID with `--scope children` | The specified page's immediate layers, without changing the active page |
| `--sources ID,ID` | One [ordered source receipt](sources.md) with verified paths and layer trees across pages. Aliases from `--config` also work. Add `--native` for a [derivation receipt](derive.md). |
| `--scope text` | Ordered text IDs and characters in the requested subtree |
| `--scope layers` or a bare node | Flat preorder tree with parent IDs, supported editable properties and text spans |
| `--scope render` | Same layer evidence plus a scale-one PNG. The bridge compares layers again after export. |

Each verified result prints a receipt with the operation ID, session, read number, target, binding method, elapsed time, file hashes and local directory. Small indexes and text responses are also returned inline. Layer data and renders remain in the private directory. The verifier checks response scope, identifiers, tree ordering where applicable and PNG headers, size and chunk checksums. It cannot establish completeness against a compromised editor, judge the pixels, or prove cloud synchronization.

A keyed `read` can reuse a matching resident. Its receipt has `reader: "resident"` and identifies the resident in `session`. Continue with the same title and file key. Reserve `--session` for the UUID of an explicitly paired persistent reader.

When no author is paired, a Desktop `read --file-key` starts a read-only resident. The helper releases after the first verified read. Reuse the same title and key for up to 4,096 reads, 15 seconds of inactivity or eight hours total. Use `end-reads` before starting a separate author. A standalone `--once` read closes immediately. Short interactive readers still allow four reads within a 15-second idle window.

Each read observes the document again. The plugin checks the page, selected nodes and viewport at operation boundaries. When a resident author detects navigation mid-read, it can discard the partial observation and retry the read up to twice with fresh checks. It keeps the same document binding and time limit. Continuous navigation can still interrupt verification. No writer is retried. Checks cannot prevent concurrent edits or detect every change between observations.

Use `creative-figma end-reads` for your own idle reader. A short-lived reader can use `read --once` to exit after a single observation. Neither `--once` nor `end-reads` stops a resident author. Allow one command at a time. An occupied bridge, duplicate title, unselected tab at launch, changed target, interruption or uncertain completion can reject a command. The CLI never replays a dispatched write.

## Storage and trust

- A private loopback listener binds IPv4 port 47859 during setup or a session. The development plugin contacts only `http://localhost:47859`. Each launch has fresh credentials. The macOS driver allows 1.8 seconds for Desktop to notice the staged file before dispatch. After a managed resident pairs, the worker restores the inert entry point on disk and retains exclusive ownership of the listener. Other sessions restore the entry point at orderly shutdown. The listener accepts a single claim. The pairing code never appears in the staged file.
- Owner-only Unix sockets separate reader requests, resident control and author tasks. Long home paths use a short private socket directory under the OS temporary directory. The reader never receives grants. A managed drawing recipe is fixed when the worker launches. The paired worker accepts structured commands and single-use grants for specific operations. Its control socket cannot upload a new recipe.
- The helper cache under the OS temporary directory is keyed by source and toolchain. The launcher checks the binary digest before dispatch. The bridge checks document identity separately on every launch.
- A read may inspect up to 10,000 nodes. The PNG limit is 12 MiB and the full wire receipt limit is 32 MiB. The reader stores `reads/<id>/data.json`, optional `render.png` and `receipt.json` under the private home. They can contain sensitive design data and persist until you remove them. An unattended shutdown error can also leave a dated diagnostic in that home.
- Trust the current OS account, the local installation and the imported development plugin. A process running as the same user can read local files, connect to a private socket or change code. This is a single-user development boundary. Do not run competing editor automations. A menu or manifest picker can remain open after interruption because the helper avoids further actions after takeover.
- After an interruption, check the journal and `resident status` in the original private home. Use the [connection recovery](#connection-recovery) steps for the worker you own. Use `init` to replace an abandoned managed entry point only after the worker exits. Setup refuses an occupied port, an unrelated plugin and unsafe private directory permissions. To uninstall the CLI, end the session, stop your own detached resident, remove the development registration in Figma and remove only the dedicated home after retaining any needed evidence. The OS can clear the temporary compiler cache.

## Desktop acceptance

The test suite uses a simulated desktop and disposable documents. It does not certify live Figma behavior. Before relying on this bridge, rehearse on disposable files.

1. Record the frontmost application, pointer position, current document, page, selection and viewport independently. Check that the plugin is registered exactly once with hot reload off.
2. Probe a known file. Record only signal availability and match status. Test a copy with identical content and title. Check that an observable duplicate, wrong tab, wrong key or change between preparation and claim releases no content.
3. Compare a standalone read with a reused read of the same unchanged node. Check the data hashes, fourth-read shutdown and idle timeout of the short-lived reader. Confirm that an expired pairing cannot be reused.
4. Verify that takeover during launch prevents dispatch and leaves user menus alone. On a managed round, check resident reuse across commands, page-by-ID verification and preservation of the operator’s current view. Confirm an interruption never issues a second write.
5. Review the actual PNG and layers together. Record which checks depended on live editor behavior. Keep real exports and file identifiers out of public test reports.
