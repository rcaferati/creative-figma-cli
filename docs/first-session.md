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

- For a **file**, use the alphanumeric key from the Design file URL. Chrome checks the configured binding. On Desktop, supply the same key via `--background-key "$KEY"` on `apply`.
- For a **page**, use its ID from a verified index. A revision must target that page. A promotion may copy into that page from a different source. A drawing or promotion that creates a page falls outside this scope.
- For a **session**, use the exact UUID of a running [author session](local.md#author-sessions), including an attached resident. A reader cannot write. A new attachment has a different UUID. Pass `--session "$SESSION"` on `apply` for each revision or promotion. Session limits still apply.

Check [authorization recovery](recovery.md#authorization-recovery) if a policy change was interrupted.

## Prepare a first proposal

Use a disposable Design file with room for a new page. The example assumes the file is named **My design**.

- **Desktop.** After [one-time setup](local.md#one-time-setup), leave a uniquely named Design tab selected with Figma inactive. Run `explore` directly without a separate `pair` command. At its prompt, the operator enters the editor's pairing code in a private terminal within 60 seconds. Keep codes out of chat.
- **Chrome.** Follow the [separate profile instructions](browser.md#bind-one-file). The browser handles pairing in the background. For your first session, use the blank Last Light example in a disposable file. After applying the proposal and verifying it, [reopen and check the result](browser.md#recover-and-stop).

Choose **one** starting point.

```sh
# Empty file with exactly one page
creative-figma explore --title "My design" --page "Drafts" --blank --recipe last-light

# Existing work with a known top-level reference on the current page
creative-figma explore --title "My design" --page "Drafts" --from-node "$REFERENCE_ID" --recipe ./poster.mjs
```

The first command checks an index and binds the original empty page. It creates no reference layer. The second reads the index and the named layer tree in one private session. A missing reference, another open reader, a changed recipe or a nonempty file in blank mode stops the proposal. If you need to discover the node ID first, use [scoped reads](local.md#establish-identity) and the [explicit receipt path](explore.md#prepare-a-proposal) to reuse those observations.

To reuse a title from one page and a grid from another, [inspect each layer and capture both together](sources.md). Use `--sources "$TITLE_ID,$GRID_ID"` in place of `--from-node`. The order becomes part of the proposal.

Each command saves a local plan, leaving the document unchanged. The Last Light example proposes two posters and a shared mark. For your own design, replace `last-light` with a trusted recipe file. The agent controls typography, layout, native components, drawing helpers, alternatives and optional JSON data. A path such as `./last-light` always means a file.

## Authorize one change

Check the backend, file, digest, recipe, intended effects, protected state and expiry. Set `ID` to the exact operation UUID from `plan.operation`. In Autonomous or a matching Scoped mode, the agent runs the following command for the bundled example.

```sh
creative-figma apply --operation "$ID" --recipe last-light
```

For a custom drawing, supply the same recipe path. Review the source, options, file, reference and destination. Trusted code has native editor access. A page in a shared file can be visible to collaborators.

1. **Verify the writer.** Desktop prompts for the pairing code and releases the helper after the live check. Chrome verifies the original binding. Failure stops the request before authorization. Pairing grants no write permission.
2. **Authorize the exact proposal.** `apply` checks the active mode and limits. It never prompts for a manual override. Keep the page, selection and view unchanged. The original 15-minute proposal expiry still applies, even if a scope lasts longer.
3. **Wait for verification.** The writer captures the relevant state again. A mismatch stops the write before a permit is issued. A fresh read-only observer checks the result automatically. Enter a new code if prompted on Desktop.

For [experimental Desktop background pairing](local.md#background-pairing), append `--background-key "$KEY"`. This handles both pairing prompts. Chrome never takes this flag.

### Manual approval

For Manual mode or an explicit one-off exception, the operator runs `creative-figma approve --operation "$ID" --recipe last-light` in a private terminal. This always requests one decision and preserves the configured mode. Review the live check and full proposal. Type the last 12 characters of the digest on macOS. On Windows type the fresh challenge, a space and the final 12 characters of the digest. Return alone cancels. Keep the decision outside the proposing agent's control. A terminal refuses piped consent but cannot authenticate a human against another process running as the same user.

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

A [revision](revise.md) or [promotion](promote.md) produces a new proposal. Use `creative-figma apply --operation "$NEW_ID"` without a recipe, or have the operator use `approve` in Manual. An interrupted write may have taken effect. Keep the original ID, inspect the evidence and use [read-only recovery](recovery.md). Never repeat a write to obtain a receipt.
