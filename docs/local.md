# Figma Desktop bridge and sessions

[Overview](../README.md) · [Chrome setup and sessions](browser.md) · [Operation contract](operations.md) · [Last Light](../examples/last-light.md)

These instructions cover macOS Desktop only. For Chrome, use a separate private home and [bind the browser editor by file key](browser.md#bind-one-file). Skip Desktop registration, Accessibility and pairing codes.

The CLI supports one operator, one local bridge installation and one target Figma Design file at a time. Other files may be open in separate tabs. After [persistent pairing](#persistent-read-only-sessions) you can work in another tab while the reader stays bound to its original instance. Reusable readers have no write command or arbitrary script channel. By default [drawing](explore.md), [targeted revisions](revise.md) and [promotion](promote.md) each pair a one-shot writer, then launch a fresh reader for verification. An optional [author session](#author-sessions) keeps one plugin open for follow-up work on a verified exploration.

The native helper requires macOS, Swift command line tools, an existing Accessibility grant and the English desktop menus. The CLI requires Node.js 22.13 or later.

## One-time setup

1. After [installation](../README.md#get-connected), grant the app running the CLI access in **System Settings → Privacy & Security → Accessibility**. In Figma Desktop, leave **Plugins → Development → Hot reload plugin** off.
2. Select a uniquely named Design file in Figma’s main window. Leave it visible and unminimized with no open menu or dialog. Switch to the terminal and keep the Mac unlocked.
3. Run `creative-figma setup`, or `./bin/creative-figma setup` from a checkout. Setup discovers the selected title, creates missing bridge files and checks registration. If the bridge is missing, setup tries once to import its manifest automatically. An existing registration goes straight to the read-only connection check.
4. Only the one-time import may bring Figma to the front. Let the helper finish. It tries to return to your previous app when safe. To skip the picker or [recover from an interrupted import](#manual-import-and-recovery), use `creative-figma setup --manual`.

The default home is `~/.creative-figma`. To isolate the installation, set `CREATIVE_FIGMA_HOME` to an absolute, owner-only directory outside the checkout before setup. Use the same home for subsequent commands.

Setup uses the discovered title only for this check. It exports no design content, starts no paired reader and grants no permissions. Reads, edits and verification never activate Figma. The helper never uses the pointer or sends keystrokes.

When `pairingRequired` is true, choose the path for your task.

- **First proposal.** Run [`explore`](first-session.md#prepare-a-first-proposal) directly. It prompts for the pairing code and closes its reader when finished.
- **Standalone reads.** [Start a reader with `pair`](#establish-identity). End that reader with `creative-figma end-reads` before starting a separate proposal. An open reader can cause `bridge-not-idle`.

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

1. Cancel any remaining picker and check **Plugins → Development**. A single **Creative Figma Bridge** should list **Read only** then **Pair**. Close the menu and return to the terminal.
2. Run `creative-figma setup --manual` with the same target options. This checks registration without opening a picker. If the connection succeeds, you're done. Resolve conflicting registrations separately. A matching name alone cannot confirm the manifest path.
3. Only if the bridge is absent and the command reports `bridge-registration-required`, choose **Plugins → Development → Import plugin from manifest** in Figma Desktop. Select the printed `bridge/manifest.json` once. For a hidden folder, use **Go to Folder** with the printed path.
4. Keep **Hot reload plugin** off. Return to the terminal and rerun `creative-figma setup --manual` to verify the connection.

### How automatic import works

The helper waits for a recognizable manifest dialog in the selected editor. It supports list and table layouts with verifiable local file URLs. It rechecks the selected row and bridge files before submitting. An existing registration skips the picker. A successful setup also requires a read-only response from the bridge.

To reach the hidden installation folder, the helper can create a temporary Finder alias named `! Creative Figma Bridge <UUID>` in your Mac home folder. It checks the alias identity and destination before cleanup. After an interruption, remove a leftover alias only if you have confirmed it points to the bridge folder.

## Establish identity

With several Figma windows open, leave the target selected in just one visible, unminimized window. The launcher can use a secondary window. It keeps the original main and focused window pinned, checks the selected tab in the target window, and rejects duplicate titles or tabs across the windows it can observe. It also checks the main window when macOS omits it from the visible list. These identity checks never raise a window or restore a user's selection.

```sh
creative-figma health --title "Last Light" --file-key SampleKey
creative-figma probe --title "Last Light" --file-key SampleKey
```

Health inspects the desktop without opening a menu. A cold editor can report `reportingRequired`. During a normal launch the helper may temporarily enable the editor's Accessibility reporting if it was known to be off. It restores that setting on normal completion or cancellation and reports a failed restoration. A forced process exit can prevent cleanup.

Probe dispatches the read-only plugin and returns signal status without exporting a layer, title, URL, file key or image. A supplied key must match the plugin or the desktop document URL. A contradictory signal blocks the operation. The desktop pins an observed key and checks it throughout the session. A matching title supports tab selection only. Figma [limits access to the plugin file key](https://developers.figma.com/docs/plugins/api/figma/#filekey), and some windows expose no document URL.

If no key can be verified, establish a temporary binding to the running instance. Use a visible inactive window where you can identify the document and see its notification. Run the first command, then pass the displayed eight digits to the second. The dash reads from standard input until EOF. You can also pass the digits directly, which can expose them in shell history and process listings.

```sh
creative-figma pair --title "Last Light"
creative-figma read --title "Last Light" --pair-code -
creative-figma read 1:2 --scope text --title "Last Light"
creative-figma end-reads
```

The code expires after 60 seconds. The initial read consumes it. An incorrect code ends the session. Pairing identifies only the running instance that displayed the code. It cannot carry file identity across launches. If the notification is obscured, stop the reader or let it expire. Do not guess a code or fall back to the title.

## Background pairing

**Experimental.** On the test Mac the native menu accepted the Pair action from another desktop, but no plugin handshake completed, even after 75 seconds. Keep a successfully paired session open for reliable work across desktops.

With the bridge already registered, use `--background-key` to request a **cold plugin start**. Figma Desktop must already be running with the target selected in its inactive main window. The file key is the segment after `/design/` or `/file/` in the trusted Figma URL. Use the key for this file each time. Like other CLI arguments, it may appear in process listings and shell history.

```sh
creative-figma health --title "$TITLE" --background-key "$KEY"
creative-figma pair --persistent --title "$TITLE" --background-key "$KEY"
```

Health inspects the window and registration without starting a plugin. `ready` refers to the preflight only. When `reportingRequired` is true, the launcher can temporarily request Accessibility reporting for the selected window. This includes a visible editor that exposes the right URL and labels before its Main menu is actionable. In that case health reports `editor-not-ready`. The launcher waits up to 12 seconds for two observations of a closed menu that supports pressing. A busy menu or mismatched file stops the attempt. The helper checks that the reporting setting was restored on return.

The helper checks the selected tab, the top-level editor URL and the native **Plugins → Development → Creative Figma Bridge → Pair** item. It can recognize an inactive main window omitted from the current desktop’s window list. It refuses conflicting window signals, a hidden or minimized app, an unselected tab, an unavailable editor key or an ambiguous document. It never changes tabs, pages or Spaces. The ordinary visible-window path still uses the editor menu.

On success the second command starts a read-only plugin, privately checks the new eight-digit notification in the pinned editor and returns the initial index. Keep the receipt with `backgroundPaired: true` and `desktopReleased: true`. Continue with the session UUID below. No manual code entry is needed. A reader has no write operations.

For a standalone write, end the reader first. The agent can request background pairing for both the writer and its separate observer. Use the new proposal's operation ID and supply the same recipe only for an exploration.

```sh
creative-figma apply --operation "$ID" --recipe last-light --background-key "$KEY"
```

The writer checks the live target and releases the desktop before authorization. You can apply the drawing automatically in [Autonomous or a matching file scope](first-session.md#choose-an-authorization-mode). A page scope excludes new pages. In Manual, the operator runs `approve` in place of `apply` and checks the proposal in their terminal. Leave the original file, page, selection and view unchanged. The writer repeats the live capture before it can obtain a permit. The observer requires its own plugin launch after the write. If verification fails, inspect the operation and follow [read-only recovery](recovery.md).

For an existing verified exploration, end the reader first. With the original base page selected, run the same health check and start the author in a separate terminal.

```sh
creative-figma author --from "$EXPLORATION" --background-key "$KEY"
```

Keep that process running after it reports `desktopReleased: true` and `writeAuthority: false`. The [author workflow](#author-sessions) still requires a single-use permit per write and a fresh verification task. The key and the notification establish a session only. Neither can approve anything.

**If startup stops** after an application restart, macOS can expose the title and menu before the selected tab or editor URL. A `tab-unavailable` or `editor-key-unavailable` result leaves the bridge idle. A missing or ambiguous notification also prevents pairing. Check the document and rerun health before starting another session. There is no automatic fallback to title-only pairing or to moving a window.

## Persistent read-only sessions

Use this optional mode to keep reading one running plugin instance while you work elsewhere. Start with the target tab selected in a visible, inactive window on the current desktop. Use a private terminal to pair. Enter the code at the second command, then press Return and Control-D.

```sh
creative-figma pair --title "Last Light" --persistent
creative-figma read --title "Last Light" --pair-code -
```

Wait for the first verified receipt with `reader` set to `persistent` and `desktopReleased` set to `true`. The launcher has completed its final context check, restored temporary reporting and exited. Keep the file and plugin open. You can now try changing desktops or working in another file. Set `SESSION` to the receipt's `session` UUID and use the same title on each request.

```sh
creative-figma read 1:2 --scope text --title "Last Light" --session "$SESSION"
creative-figma read 1:2 --scope render --title "Last Light" --session "$SESSION"
creative-figma end-reads --session "$SESSION"
```

Each request goes to the original paired instance over the private local reader. A stale session fails without a desktop launch. The plugin checks the document title, available file key, page, selection and view. Changing those, unloading the plugin or losing the connection can end the session. Re-pair explicitly after checking the target. The UUID selects a session within the local account. It grants no write authority.

The session accepts up to 4,096 reads including the initial read. A successful read renews the 30-minute idle limit within an eight-hour admission window from handoff. An already admitted read may finish later. The session occupies the bridge exclusively. End it before starting a different reader or an author, preparing a new live proposal or making a standalone write. If you lose the UUID, bare `end-reads` stops the current idle reader for this installation. Use the scoped command during normal work. See [connection recovery](#connection-recovery) if the worker becomes unreachable.

## Author sessions

Use `author` for a round of review, revision and promotion. The session belongs to one verified exploration in the current private home. Each write needs its own proposal, live checks and permit. An author session cannot run a drawing recipe.

### Pair once

End any active reader first. Set `EXPLORATION` to the original verified `explore` operation ID. Select the target tab and the **original page that was active before drawing**. Keep the draft on its separate page. Leave the Figma window visible on the current desktop and switch to a private terminal.

```sh
creative-figma author --from "$EXPLORATION"
```

Check the document and enter the eight digits shown in that editor at the pairing prompt. Press Return. Wait for the JSON response showing `desktopReleased: true` and `writeAuthority: false`. Confirm the title, exploration ID and draft page ID. Keep this process, the file and the plugin open. Once the helper exits you can work in another file. Leave the target's page, selection and viewport unchanged.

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

Set `REVISION` to the new proposal's `plan.operation`. For automatic writes use Autonomous or an operator-configured scope for this exact session. A Desktop file or page scope uses a standalone writer with `--background-key`. In Manual the operator reviews the proposal and uses `approve` in place of `apply`.

```sh
creative-figma apply --operation "$REVISION" --session "$SESSION"
```

The worker runs a fresh read-only check against the proposal before authorization. It checks again after the decision and before issuing a permit. Leave the session idle while authorization is pending. A different task or a reconnect invalidates the first check. These checks and the final read-only verification use the **same plugin instance**. This also applies to an attached resident. The observer receives no write grant. The standalone workflow launches a separate observer. Neither workflow proves cloud synchronization.

Use `--session` alone for the existing connection. It cannot be combined with `--background-key` or a drawing recipe. Pairing the author with a background key at startup leaves the same authorization settings in force.

For another edit, refresh the exploration review and context again. To [promote](promote.md) a verified revision, use the revision ID and its `after-…` baseline from `context`. Add `--session "$SESSION"` to the promotion proposal and to `apply` or `approve` with the new promotion ID.

### Recover and close

If a reply goes missing, inspect the operation locally with `creative-figma inspect --operation "$ID"`. Never repeat the write. If a permit was issued and no writer is active, use `creative-figma reconcile --operation "$ID" --session "$SESSION"` for a fresh read. A worker with an unresolved write allows only reconciliation of that operation or shutdown. If the session has ended, follow the [recovery guide](recovery.md) for a separately paired check.

```sh
creative-figma end-author --session "$SESSION"
```

The foreground worker owns the bridge exclusively. Successful reviews, proposals and verified operations refresh a 30-minute idle limit within an eight-hour session. Leave time for verification. The 15-minute proposal expiry and short permit window still apply to each write.

## Resident bridge

Use this opt-in mode to return to **one verified exploration** from new terminals or another macOS desktop. It occupies the local bridge exclusively. End other readers and authors first. Keep the original base page selected with the target visible, Figma inactive and hot reload off for the initial pairing. Use the same private home on each invocation.

1. Set `EXPLORATION` to the verified drawing operation ID. Check the selected editor with [background pairing](#background-pairing). Run the following once with a trusted file key. For manual pairing, omit `--background-key` and answer the private terminal prompt.

   ```sh
   creative-figma resident start --from "$EXPLORATION" --background-key "$KEY"
   ```

   Check the returned `from` and draft `pageId`. Expect `desktopReleased: true`, `attached: false`, `writeAuthority: false` and, with a key, `backgroundPaired: true`. Save the `resident` UUID as `RESIDENT`. The CLI exits after handing off to a detached local worker. Keep the plugin and document open with the original view unchanged. You can now switch desktops.

2. In a fresh shell, restore the two IDs and private home. Check the existing resident before attaching.

   ```sh
   creative-figma resident status
   creative-figma resident attach --resident "$RESIDENT" --from "$EXPLORATION"
   ```

   Status reports the last successful proof and deadlines. It cannot issue an author handle or establish current document readiness. Attach checks both IDs, challenges the original plugin, waits for a fresh view-checked poll and rechecks the local plan and pending writes. It returns a new `session` UUID. Save it as `SESSION`. If `verificationRequired` is true, inspect the journal and reconcile the outstanding operation read-only before continuing.

3. Use the [author workflow](#author-sessions) with this session. For example, review all drafts and then detach.

   ```sh
   creative-figma review --operation "$EXPLORATION" --session "$SESSION"
   creative-figma end-author --session "$SESSION"
   ```

   Detach invalidates that session immediately. Repeat step 2 for another session. An authorization scoped to the previous UUID cannot transfer to the new one. Each revision or promotion needs its own permit and a fresh read-only verification task. A missing write reply requires [recovery](recovery.md). Never replay a write. No drawing recipe or arbitrary script runs through this connection.

4. Stop the detached worker and plugin when finished. This also works from another desktop.

   ```sh
   creative-figma resident stop --resident "$RESIDENT"
   ```

Only one session may attach at a time. Stop and a second attach refuse while a session is in use. If the attach reply is lost, check `resident status`. The session ID stays private. Wait for `idleExpiresAt` if you cannot end your own session. A session detaches after 30 idle minutes. The worker can remain paired without a client for up to eight hours from the original handoff. No attachment extends that deadline.

The owner-only control socket is separate from the author socket. All clients under this OS account share the private home and trust boundary. Only `resident start` launches the helper. Status, attach and stop never launch Figma or select a tab. If the worker or plugin exits, or the original binding changes, inspect pending work and pair again explicitly. No login service is installed. A cold launch from another desktop remains unconfirmed.

### After a pause or sleep

Run `creative-figma resident status` once. Check the resident ID, exploration, page and original deadline. The first client command or returning plugin poll checks elapsed time even if macOS delayed the timer callback.

- If your session is still attached, check it with `session-status` using its original UUID. A reconnect leaves the existing deadlines and authorization limits in force.
- If the same resident is detached, attach once using the original resident and exploration IDs. This challenges the plugin before issuing a fresh session. Discard the old session UUID. Check `verificationRequired` before doing anything else.
- If the resident has reached eight hours or the plugin is gone, inspect the journal. Follow [recovery after losing a resident](recovery.md#after-losing-a-resident) before starting a new pairing.

An unexpired resident can still lose its plugin connection during sleep. The worker cannot revive a closed Figma tab. A fresh attachment never renews a spent or expired write grant.

## Connection recovery

Use either command from a second terminal with the same private home. Both require the session UUID from the original handoff.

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
| Worker busy or a missing write reply | Wait for the operation, then inspect its ID. Reconcile an uncertain write read-only. Never retry the write. |
| Expired resident session | Check `resident status` and reattach if the original resident is still paired and detached. |
| Expired standalone session, closed plugin, changed target, rejected proof or exhausted retries | Inspect pending work. Pair explicitly with the intended tab on the current desktop. |

The worker gives the plugin up to 30 seconds to return after a dropped idle stream. A worker exit, plugin restart or prolonged suspension can require fresh pairing. Restarting the author restores unresolved write checks from the journal. The read-only reader cannot become an author through reconnection.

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

The default reader handles at most four reads and expires after 15 seconds idle between reads. A follow-up always observes the document again. The native helper checks context at claim and on both sides of each default read. The plugin checks the page, selected nodes and viewport at operation boundaries. Observation has gaps. The launcher cannot prevent a concurrent edit or guarantee that changes between checks were visible. It never tries to restore a view the user changed.

Use `creative-figma end-reads` to close an idle reader early. For an isolated observation, end an existing session first and use `read --once`. A first paired read can also use `--once`. Allow one command at a time. An occupied reader, duplicate title, unselected tab, changed target, interrupted launch, takeover or uncertain completion can reject a command. The CLI never replays a dispatched task.

## Storage and trust

- A private loopback listener binds IPv4 port 47859 during setup or a session. The development plugin contacts only `http://localhost:47859`. Each launch has fresh credentials. The idle plugin entry point closes immediately. The macOS driver allows 1.8 seconds for Desktop to notice the staged file before dispatch. The host keeps the file stable until orderly shutdown, then restores the inert entry point. The listener accepts a single claim. The pairing code never appears in the staged file.
- The reader uses an owner-only Unix socket for scoped reads and shutdown. Long home paths use a short private socket directory under the OS temporary directory. A separate owner-only author socket accepts structured commands, including a single-use grant for an authorized revision or promotion. The reader socket never receives grants.
- The helper cache under the OS temporary directory is keyed by source and toolchain. The launcher checks the binary digest before dispatch. The bridge checks document identity separately on every launch.
- A read may inspect up to 10,000 nodes. The PNG limit is 12 MiB and the full wire receipt limit is 32 MiB. The reader stores `reads/<id>/data.json`, optional `render.png` and `receipt.json` under the private home. They can contain sensitive design data and persist until you remove them. An unattended shutdown error can also leave a dated diagnostic in that home.
- Trust the current OS account, the local installation and the imported development plugin. A process running as the same user can read local files, connect to a private socket or change code. This is a single-user development boundary. Do not run competing editor automations. A menu or manifest picker can remain open after interruption because the helper avoids further actions after takeover.
- For an interrupted launch, wait for the helper to finish. Close any remaining reader with `end-reads` or author with `end-author --session "$SESSION"`. Use `init` to replace an abandoned managed entry point only after the worker exits. Setup refuses an occupied port, an unrelated plugin and unsafe private directory permissions. To uninstall the CLI, end the session, remove the development registration in Figma and remove only the dedicated home after retaining any needed evidence. The OS can clear the temporary compiler cache.

## Desktop acceptance

The test suite uses a simulated desktop and disposable documents. It does not certify live Figma behavior. Before relying on this bridge, rehearse on disposable files.

1. Record the frontmost application, pointer position, current document, page, selection and viewport independently. Check that the plugin is registered exactly once with hot reload off.
2. Probe a known file. Record only signal availability and match status. Test a copy with identical content and title. Check that an observable duplicate, wrong tab, wrong key or change between preparation and claim releases no content.
3. Compare a standalone read with a reused read of the same unchanged node. Check the data hashes, the fourth-read shutdown and the idle timeout. Confirm an expired pairing cannot be reused.
4. Change the selected tab or foreground application during launch. Confirm refusal and absence of recovery input. Verify original state after an uninterrupted session, and preservation of the operator's changes after interruption.
5. Review the actual PNG and layers together. Record which checks depended on live editor behavior. Keep real exports and file identifiers out of public test reports.
