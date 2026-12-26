<p>
  <img src="docs/readme/quickstart.png" width="864" alt="Creative Figma CLI — A command-line tool for AI agents. Creative freedom. Predictable execution.">
</p>

**Creative Figma CLI** lets AI agents draw and revise editable Figma layers from a terminal. You approve each change. A separate reader checks the result.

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

## Propose your first two posters

**On macOS**, follow the [Desktop setup guide](docs/local.md#one-time-setup) for permissions. In Figma Desktop, open a blank, single-page Design file named **My design**. Make sure no other tab has that name. Leave the file selected and visible behind your terminal. Run each command separately.

```sh
creative-figma setup --title "My design"
creative-figma explore --title "My design" --page "Drafts" \
  --blank --recipe last-light
```

[Desktop requirements](docs/local.md) · [Chrome setup](docs/browser.md) · [What the agent reads](skills/creative-figma/SKILL.md)

`setup` checks the connection and may bring Figma forward once to import Creative Figma Bridge. Go straight to `explore`. It prompts for the pairing code in your terminal and saves a local plan. Leave the [standalone `pair` command](docs/local.md#establish-identity) for separate reads. Your canvas is still empty.

### Review the plan in your own terminal

Check the file, the **Drafts** page, the [recipe source](examples/last-light/posters.mjs) and the digest. Set `ID="<UUID>"` in your shell, replacing `<UUID>` with the value of `plan.operation`. Run `approve` yourself and confirm only if the [live check](docs/first-session.md#authorize-one-change) matches. Anyone with file access may see the new page.

```sh
creative-figma approve --operation "$ID" --recipe last-light
creative-figma inspect --operation "$ID"
```

A fresh reader checks the new page and saves the layer data and PNGs. `inspect` shows the outcome of that operation without contacting Figma.

<p>
  <img src="docs/readme/last-light.png" width="864" alt="Last Light — The cover and the star chart, two editable 720 × 960 posters that share one observatory mark.">
</p>

## Why separate the commands?

CAPE gives the agent room to choose the composition while keeping [each decision about your file](docs/operations.md) explicit.

| Command | What it does | Why it matters |
| --- | --- | --- |
| [`explore`](docs/explore.md) | Saves a proposal with a specific recipe and target. | You can review an idea before it changes a shared file. |
| [`approve`](docs/first-session.md#authorize-one-change) | Checks the live file, asks you and checks again. | Your decision covers one proposal. A changed target stops the write. |
| [`revise`](docs/revise.md) | Proposes edits to selected layers in a verified draft. | A small change has a small, reviewable scope. |
| [`promote`](docs/promote.md) | Proposes an editable copy of the chosen design. | You can keep the alternatives and check the copy. |

## Beyond the sample

For **Moon Pool**, the agent combined the lettering from *High Tide* with the jellyfish from *Medusa Nocturna*. A custom recipe reused 55 layers to compose *Lunar Transit*.

<p>
  <img src="docs/readme/moon-pool.png" width="864" alt="Three Moon Pool posters, from left to right. High Tide supplies the blue lettering, Medusa Nocturna the luminous jellyfish, and Lunar Transit combines both.">
</p>

To work with your own layers, set `TITLE` to the file name and `HEADING` and `ILLUSTRATION` to two layer IDs from a [verified read](docs/sources.md) of that file. End the read session first. The [built-in recipe](examples/derive/stack.mjs) stacks [native copies](docs/derive.md) on a new **Composition** page after approval.

```sh
creative-figma explore --title "$TITLE" --page "Composition" \
  --derive --sources "$HEADING,$ILLUSTRATION" --recipe stack-sources
```

Use a [trusted custom recipe](docs/explore.md#write-a-recipe) for a different layout. If confirmation is interrupted, inspect the original operation and [reconcile by reading](docs/recovery.md). Never replay the write.

---

[First session](docs/first-session.md) · [Desktop setup](docs/local.md) · [Chrome setup](docs/browser.md) · [Agent skill](skills/creative-figma/SKILL.md) · [Recovery](docs/recovery.md)

Desktop setup imports the bundled Creative Figma Bridge. When using Chrome, work in a disposable file. The CLI verifies changes in the editor. Check cloud sync before closing a shared file.

To uninstall the command, run `npm uninstall -g creative-figma`. This leaves the local journal, browser profile and Desktop plugin registration in place.

Licensed under the [MIT License](LICENSE). This project has no affiliation with or endorsement from Figma.
