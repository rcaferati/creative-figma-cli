<p>
  <img src="docs/readme/quickstart.png" width="864" alt="Creative Figma CLI — A command-line tool for AI agents. Creative freedom. Predictable execution.">
</p>

**Creative Figma CLI** lets AI agents draw and revise editable Figma layers from a terminal. Agents can work autonomously by default. A fresh read-only check verifies every write.

[**The CAPE Principle · Creative Agency, Predictable Execution**](#why-separate-the-commands)

> **Maximize expressive freedom. Minimize uncertainty about the consequences of actions.**

<a name="get-connected"></a>

## Install and run the guide

Use Node.js 22.13 or later and npm. On Windows, follow the [PowerShell instructions](docs/browser.md#install-in-a-separate-home). On macOS, install [`creative-figma`](https://www.npmjs.com/package/creative-figma) and run the guide.

```sh
npm install -g creative-figma
creative-figma guide
```

The guide works offline and leaves Figma closed. It returns JSON with the workflow, the example recipe path and its hash. Run `creative-figma --version` to check the installed version.

### Give your agent the skill

Install the CLI above first. Pick **one** method per agent. Each uses the same [Creative Figma skill](skills/creative-figma/SKILL.md) to plan a change, apply it once and check the result. If your agent already has the skill, skip this step.

**Claude Code** · Add the Caferati marketplace and install the plugin from your terminal.

```sh
claude plugin marketplace add rcaferati/creative-figma-cli
claude plugin install creative-figma@caferati
```

**Codex** · Use a current Codex CLI with `codex plugin` support.

```sh
codex plugin marketplace add rcaferati/creative-figma-cli
codex plugin add creative-figma@caferati
```

**Cursor and other agents** · Run the [Agent Skills installer](https://github.com/vercel-labs/skills) from your project.

```sh
npx skills add rcaferati/creative-figma-cli --skill creative-figma -a cursor
```

Replace `cursor` with `github-copilot`, `gemini-cli`, `opencode`, `windsurf`, `cline`, `amp`, `antigravity`, `claude-code` or `codex`. You can also [install the bundled skill offline](docs/first-session.md#before-opening-figma).

Start a new session and try this prompt before connecting Figma.

> Use Creative Figma CLI to run the offline guide and explain how you would verify a change. Keep Figma closed.

Installing the skill leaves [your authorization mode](#choose-how-the-agent-can-write) unchanged.

## Keep working on the same page

Start with `creative-figma context --operation "$ID"` for a verified draft. Use [revise](docs/revise.md) to change its layers. For a new screen, pass the existing `pageId` to [explore](docs/explore.md). Each addition gets its own operation ID and preserves earlier work. Create a separate page only when you choose one.

```sh
# Change an eligible layer on the reviewed frame
creative-figma revise --from "$ID" --baseline "$BASELINE" --frame "$FRAME" --node "$NODE" --property opacity --value 0.8

# Or add editable frames to the same page
creative-figma explore --title "$TITLE" --destination "$PAGE_ID" --recipe ./screen.mjs
```

Both commands prepare proposals. Apply the chosen proposal once. For the next revision, use the `parentOperation` returned by `context` on the last revision and refresh its review. This is CAPE in practice. The agent can invent a new design while changing only the part of the file the brief calls for.

## Propose your first two posters

**On macOS**, follow the [Desktop setup guide](docs/local.md#one-time-setup) for permissions. In Figma Desktop, open a blank, single-page Design file named **My design**. Make sure no other tab has that name. One-time setup checks for the selected file in a visible, inactive window. Set `KEY` from the trusted file URL and run each command separately.

```sh
creative-figma setup --title "My design"
creative-figma read --title "My design" --file-key "$KEY" --once
# Set PAGE_ID to the page ID from the returned index.
creative-figma explore --title "My design" --destination "$PAGE_ID" --recipe last-light --background-key "$KEY"
```

[Desktop requirements](docs/local.md) · [Chrome setup](docs/browser.md) · [What the agent reads](skills/creative-figma/SKILL.md)

`setup` checks the connection and may bring Figma forward once to import Creative Figma Bridge. Use the index to confirm the destination before running `explore`. It starts a document-bound [resident bridge](docs/local.md#resident-bridge), pairs once and saves a local plan. Your canvas is still empty. Keep the same key on the Desktop apply command. Omit the Desktop key flags in Chrome.

### Apply the plan and check the result

Check the target file, the existing page ID and the [recipe source](examples/last-light/posters.mjs). Set `ID` to the value of `plan.operation`. The agent can apply the proposal directly. Anyone with file access may see the additions.

```sh
creative-figma apply --operation "$ID" --recipe last-light --background-key "$KEY"
creative-figma inspect --operation "$ID"
```

A fresh read-only task checks the added frames and saves layer data and PNGs. `inspect` shows the outcome offline. The same resident handles follow-up work across CLI restarts. With the file open and paired, you can work in Figma and change pages between tasks. The CLI checks pages by ID and leaves your view alone.

**Keep one pairing for multiple recipes.** On Desktop, use the same file key for each `explore` and `apply`. You can draw a second direction, then review the first by operation ID while the plugin stays paired. [Hold the connection](docs/local.md#preparing-the-next-recipe) while preparing a longer recipe.

When a new connection is needed, a keyed Desktop launch can wait up to 30 seconds if Figma is in front or a menu is busy. You can keep working. If the CLI reports `pairing-deferred`, that pairing never started and nothing is queued. [Desktop pairing details](docs/local.md#when-a-new-connection-is-needed) · [Chrome setup](docs/browser.md)

## Choose how the agent can write

Run `creative-figma auth status` to check the mode for the current private CLI home. All three modes check the live target, issue a single-use permit for the exact proposal and verify the result independently.

| Mode | How it works |
| --- | --- |
| **Autonomous** · default | The agent uses `apply` in the paired Desktop file or configured Chrome target without pausing for approval. |
| **Scoped** | Limit automatic writes to a specific file, existing page or author session. For example, `creative-figma auth scoped --file-key "$KEY" --minutes 30` allows work in one file for 30 minutes. |
| **Manual** | Run `creative-figma auth manual` to require a separate operator decision for each proposal with `approve`. |

See [authorization settings](docs/first-session.md#choose-an-authorization-mode) for page and session limits, expiry and revocation. Use trusted recipes only. They run with native editor access.

<p>
  <img src="docs/readme/last-light.png" width="864" alt="Last Light — The cover and the star chart, two editable 720 × 960 posters that share one observatory mark.">
</p>

## Why separate the commands?

CAPE gives the agent room to choose the composition while keeping [each decision about your file](docs/operations.md) explicit.

| Command | What it does | Why it matters |
| --- | --- | --- |
| [`explore`](docs/explore.md) | Saves a proposal with a specific recipe and target. | You can review an idea before it changes a shared file. |
| [`apply`](docs/first-session.md#authorize-one-change) | Checks the live file and authorization, writes once and verifies. | A changed target stops the write. A missing result stays unresolved. |
| [`approve`](docs/first-session.md#authorize-one-change) | Requests one decision in the operator’s terminal. | You can authorize one change without changing the mode. |
| [`revise`](docs/revise.md) | Proposes edits to selected layers in a verified draft. | A small change has a small, reviewable scope. |
| [`promote`](docs/promote.md) | Proposes an editable copy of the chosen design. | You can keep the alternatives and check the copy. |

## Beyond the sample

For **Moon Pool**, the agent combined the lettering from *High Tide* with the jellyfish from *Medusa Nocturna*. A custom recipe reused 55 layers to compose *Lunar Transit*.

<p>
  <img src="docs/readme/moon-pool.png" width="864" alt="Three Moon Pool posters, from left to right. High Tide supplies the blue lettering, Medusa Nocturna the luminous jellyfish, and Lunar Transit combines both.">
</p>

To work with your own layers, set `TITLE` to the file name and `HEADING` and `ILLUSTRATION` to two layer IDs from a [verified read](docs/sources.md) of that file. End the read session first. Apply the new proposal to stack [native copies](docs/derive.md) on the existing page identified by `PAGE_ID` using the [built-in recipe](examples/derive/stack.mjs).

```sh
creative-figma explore --title "$TITLE" --destination "$PAGE_ID" \
  --derive --sources "$HEADING,$ILLUSTRATION" --recipe stack-sources
```

Use a [trusted custom recipe](docs/explore.md#write-a-recipe) for a different layout. If confirmation is interrupted, inspect the original operation and [reconcile by reading](docs/recovery.md). Never replay the write.

---

[First session](docs/first-session.md) · [Desktop setup](docs/local.md) · [Chrome setup](docs/browser.md) · [Agent skill](skills/creative-figma/SKILL.md) · [Recovery](docs/recovery.md)

Desktop setup imports the bundled Creative Figma Bridge. When using Chrome, work in a disposable file. The CLI verifies changes in the editor. Check cloud sync before closing a shared file.

To uninstall the command, run `npm uninstall -g creative-figma`. This leaves the local journal, browser profile and Desktop plugin registration in place.

[Privacy notice](https://github.com/rcaferati/creative-figma-cli/blob/main/PRIVACY.md) · [MIT License](LICENSE)

This project has no affiliation with or endorsement from Figma.
