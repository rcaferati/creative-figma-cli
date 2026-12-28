# First design with an agent

[Desktop setup](local.md) · [Chrome setup](browser.md) · [Agent skill](../skills/creative-figma/SKILL.md) · [Recipe API](explore.md#write-a-recipe) · [Recovery](recovery.md)

An agent can prepare and apply an original composition. You choose how much authority to delegate. The CLI verifies every write independently.

## Before opening Figma

```sh
creative-figma guide
creative-figma skill
```

These commands work offline before setup. The guide returns JSON with a walkthrough and the bundled recipe's absolute path and SHA-256. The skill command locates the packaged instructions. Read them in place or copy them to an existing agent skills directory that you choose.

```sh
creative-figma skill install --dir "$SKILLS_ROOT"
```

The destination is `$SKILLS_ROOT/creative-figma/SKILL.md`. An identical copy returns `unchanged`. A conflicting file or a symlink in the path stops installation. The CLI never edits agent settings. Check how your host discovers local skills. For a repository checkout, see [AGENTS.md](../AGENTS.md).

## Choose an authorization mode

After setup, run `creative-figma auth status` in the same private home as the agent. **Autonomous** is the default. The agent can apply proposals in the paired Desktop document or bound Chrome file without a human decision for each write. Use only a trusted installation, agent and recipe. Native editor code can reach beyond a proposal.

For tighter limits, choose one of the following in your own terminal. Each setting replaces the previous one for this private home. These commands change local authorization only.

```sh
# Limit automatic writes to one file for 30 minutes
creative-figma auth scoped --file-key "$KEY" --minutes 30

# Limit writes to one existing page in that file
creative-figma auth scoped --file-key "$KEY" --page-id "$PAGE_ID"

# Limit writes to the current author session
creative-figma auth scoped --session "$SESSION"

# Require a separate decision for each write
creative-figma auth manual
```

A scope lasts 60 minutes by default. Use `--minutes` with an integer from 1 to 1440. An expired scope stops automatic writes. `creative-figma auth revoke` returns to Manual. It cannot undo a write already issued. Use `creative-figma auth autonomous` to enable automatic writes across the workspace again. Selecting Scoped or re-enabling Autonomous requires one terminal confirmation of the new policy. Check the scope and expiry and enter the requested digest suffix and any challenge within 60 seconds. Keep policy changes under the operator's control. The CLI trusts processes running as the local account.

- For a **file**, use the alphanumeric key from the Design file URL. Chrome checks the configured binding. On Desktop, supply the same `--background-key "$KEY"` when pairing and on `apply`.
- For a **page**, use its ID from a verified index. Revisions and recipe additions must target that page. A promotion may copy into that page from a different source. A drawing or promotion that creates a page falls outside this scope.
- For a **session**, use the exact UUID of a running [author session](local.md#author-sessions), including an attached resident. A reader cannot write. A new attachment has a different UUID. Pass `--session "$SESSION"` on `apply` for each revision or promotion. Session limits still apply.

Check [authorization recovery](recovery.md#authorization-recovery) if a policy change was interrupted.

## Prepare a first proposal

Read the index in a disposable Design file and set `PAGE_ID` to the intended existing page. The example assumes the file is named **My design**.

- **Desktop.** Complete [one-time setup](local.md#one-time-setup). Set `KEY` from the trusted file URL. A live `explore` automatically pairs a [resident](local.md#resident-bridge), a background worker that keeps the plugin connected after the CLI exits. Skip `pair` and `resident start` for this workflow. For a [new keyed connection](local.md#when-a-new-connection-is-needed), the CLI checks for the selected file in an inactive, unminimized main window. It can wait up to 30 seconds for foreground use or a busy menu. On `pairing-deferred`, nothing is queued.
- **Chrome.** Follow the [separate profile instructions](browser.md#bind-one-file). The browser handles pairing in the background. Use the blank Last Light example in a disposable file. After applying the proposal and verifying it, [reopen and check the result](browser.md#recover-and-stop).

Choose **one** starting point. These examples use Desktop with a trusted file key. For Chrome, omit `--background-key "$KEY"` throughout. For interactive Desktop pairing, omit the same option and have the operator enter the editor’s eight digits at the private terminal prompt within 60 seconds. Keep codes out of chat and logs.

```sh
# Additional frames on the existing page
creative-figma preview --recipe last-light
# Inspect imagePath and set PRINT to print.path from the preview.
creative-figma explore --title "My design" --destination "$PAGE_ID" --recipe last-light --print "$PRINT" --background-key "$KEY"

# Known top-level reference on the current page
creative-figma explore --title "My design" --destination "$PAGE_ID" --from-node "$REFERENCE_ID" --recipe ./poster.mjs --background-key "$KEY"
```

The first exploration checks the index and binds the destination page by ID. It creates no reference layer. The second captures the index and the named layer tree together. A missing reference, busy bridge, changed recipe or nonempty file in blank mode stops the proposal. For previously gathered evidence, the [explicit receipt path](explore.md#prepare-a-proposal) uses `--index` and `--reference` from the same reader without a pairing flag.

On Desktop, `creative-figma resident status` shows the managed worker and current exploration ID in `from`. Save the `plan.operation` returned for each round. The CLI reads pages by ID and leaves your active page, selection and viewport alone. Keep the document and plugin open. You can use other apps, tabs or Spaces after pairing. If the initial connection is blocked, follow [Desktop startup diagnostics](local.md#when-a-new-connection-is-needed).

To reuse a title from one page and a grid from another, [inspect each layer and capture both together](sources.md). Use `--sources "$TITLE_ID,$GRID_ID"` in place of `--from-node`. The order becomes part of the proposal.

Each exploration saves a local plan, leaving the document unchanged. The Last Light example proposes two posters and a shared mark. For your own design, replace `last-light` with a trusted recipe file. The agent controls typography, layout, native components, drawing helpers, alternatives and optional JSON data. A path such as `./last-light` always means a file.

## Authorize one change

Check the backend, file, digest, recipe, intended effects, protected state and expiry. Set `ID` to the exact operation UUID from `plan.operation`. In Autonomous or a matching Scoped mode, the agent runs the following command for the bundled example.

```sh
creative-figma apply --operation "$ID" --recipe last-light --print "$PRINT" --background-key "$KEY"
```

Use the same pairing options as for `explore`. Omit `--background-key "$KEY"` for Chrome or interactive Desktop pairing. For a custom drawing, supply the same recipe path. Review the source, options, file, reference and destination. Trusted code has native editor access. A page in a shared file can be visible to collaborators.

1. **Verify the target.** Desktop challenges the matching resident and checks the live proposal with the native helper released. A new connection needs fresh pairing. Chrome verifies the original binding. Failure stops the request before authorization. Pairing grants no write permission.
2. **Authorize the exact proposal.** `apply` checks the active mode and limits. It never prompts for a manual override. The original 15-minute proposal expiry applies even if a scope lasts longer.
3. **Verify the change.** The writer captures the relevant state again before receiving a single-use permit. A mismatch stops the write. A fresh read-only task automatically checks the result. On Desktop it runs in the same paired plugin without another menu or code. The CLI then detaches, leaving the resident available for follow-up work.

### Manual approval

In Manual mode or for an explicit one-off exception, the operator runs `creative-figma approve --operation "$ID" --recipe last-light --print "$PRINT"` in a private terminal. For keyed Desktop pairing append `--background-key "$KEY"`. This requests one decision and preserves the configured mode. Review the live check and full proposal. Type the last 12 characters of the digest on macOS. On Windows type the fresh challenge, a space and the final 12 characters of the digest. Return alone cancels. Keep the decision outside the proposing agent's control. A terminal refuses piped consent but cannot authenticate a human against another process running as the same user.

## Check the result and choose the next step

```sh
creative-figma inspect --operation "$ID"
creative-figma context --operation "$ID"
```

Both read local evidence offline. Inspect summarizes milestones. Context deliberately reveals names and IDs from the newest verified observation of that operation. Review the corresponding layers and PNGs before choosing a design. This snapshot cannot guarantee that the editor is still unchanged or that Figma synchronized the file.

| Field | How to use it |
| --- | --- |
| `operation` and `baseline` | Pass them together as `--from` and `--baseline` for the reviewed state. |
| `frames[].id` | Choose which frame to revise or copy. Names alone may be ambiguous. |
| `frames[].editable` | For an exploration, identify a layer and a supported property. Live checks still apply. A revision can be promoted. To revise again, refresh the original exploration's review. |
| `baseline: null` | No usable edit targets. Follow `next`. A failed recheck can suppress a historically verified result. |

A [revision](revise.md) or [promotion](promote.md) produces a new proposal. Apply its new operation ID without a recipe. In Manual the operator uses `approve`.

| Keyed Desktop follow-up | How to use the resident |
| --- | --- |
| Read a layer or page | Use the exact `--title "My design" --file-key "$KEY"`. |
| Prepare a local `revise` proposal | Use the reviewed operation, baseline and edit targets. Omit the key. |
| `promote`, `apply`, `approve`, `review`, `revise --verify` or `reconcile` | Append the same `--background-key "$KEY"`. |
| Start another live exploration | Use the same Desktop title and key with `--destination PAGE_ID` and a new recipe. A matching managed resident keeps its pairing. [Hold the connection](local.md#preparing-the-next-recipe) while preparing another design. |
| Return to an earlier round | Run `creative-figma review --operation "$EARLIER_ID" --background-key "$KEY"` in the same private home. Use the new review for any revision. |

The resident checks the current view during each task. Verification can [record a page change](local.md#verification-after-a-page-change) without moving the canvas. An interrupted write may already have taken effect. The keyed Desktop workflow can attempt automatic read-only reconciliation. Inspect the original ID and follow [recovery](recovery.md) for any remaining uncertainty. Never repeat a write to obtain a receipt.
