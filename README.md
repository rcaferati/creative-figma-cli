<p>
  <img src="docs/readme/quickstart.png" width="864" alt="Creative Figma CLI — A command-line tool for AI agents. Creative freedom. Predictable execution.">
</p>

# Creative Figma CLI

**A command-line tool for AI agents to design, iterate and deliver editable Figma artwork.**

**Version 0.2.2 includes [CAPE Render 0.1.1](https://github.com/rcaferati/cape-render).** Write a drawing in JavaScript, see the image and try another idea with Figma closed. Choose a direction and use the same recipe to create native layers in Figma. The CLI independently verifies every write.

[**The CAPE Principle**](#why-cape) · Creative Agency, Predictable Execution

> **Maximize expressive freedom. Minimize uncertainty about the consequences of actions.**

[First render](#install-and-draw) · [Night Bloom](#one-recipe-three-colorways) · [Deliver to Figma](#from-preview-to-editable-layers) · [Agent setup](#give-your-agent-the-skill) · [What changed](CHANGELOG.md)

<a name="get-connected"></a>

## Install and draw

Use Node.js 22.13 or later and npm. On macOS, [set up the preview engine once](docs/cape.md#macos-previews) after installing, including when upgrading from 0.2.0. The installer supports Apple silicon. Windows and Linux previews use local Chrome. You can preview without a Figma account or plugin.

```sh
npm install -g creative-figma
creative-figma preview --recipe night-bloom
```

Open `imagePath` from the JSON response. You should see a scarlet poppy under a crescent moon. Save the response’s `print.path` as `PRINT` for [delivery](#from-preview-to-editable-layers).

The examples use POSIX shell quoting. On Windows, use `creative-figma.cmd` and the [PowerShell instructions](docs/browser.md#install-in-a-separate-home).

## Explore locally with CAPE Render

**Draw → see the image → revise → compare.** Each preview gets a fresh directory, so you can keep the original, try alternatives and take just one version into Figma.

A recipe is a JavaScript function that returns a drawing. Use [SVG shapes, paths and text](https://github.com/rcaferati/cape-render/blob/main/LANGUAGE.md), write helpers for repeated elements and give any one element its own treatment.

### One recipe, three colorways

In **Night Bloom**, five petals share one `ink` value. Try two more inks. The leaves, lettering and carved shadows keep their own colors.

```sh
creative-figma preview --recipe night-bloom --options '{"ink":"#B742D8"}'
creative-figma preview --recipe night-bloom --options '{"ink":"#14B8BA"}'
```

| Scarlet · original | Violet | Teal |
| :---: | :---: | :---: |
| <img src="docs/readme/night-bloom-local.png" width="264" alt="Scarlet poppy with pale green leaves under a crescent moon."> | <img src="docs/readme/night-bloom-violet.png" width="264" alt="The same poster with violet petals."> | <img src="docs/readme/night-bloom-teal.png" width="264" alt="The same poster with teal petals."> |

**Three previews, zero Figma writes.** Only the five petal fills changed. The measured layout stayed identical.

To edit the drawing, copy the [complete Night Bloom folder](examples/night-bloom). Keep `night-bloom.fonts.json` and `fonts/` beside the recipe to preserve text measurements. Try `creative-figma preview --recipe ./night-bloom/night-bloom.mjs`.

### Give the agent the image

```sh
creative-figma preview --recipe night-bloom --agent
```

A terminal prints JSON. An image-capable host can pass the `content` array directly to the agent. For a multi-frame recipe, add `--frame 2` to inspect the second frame.

If a title feels cramped, the agent can inspect the PNG, check its measured width in `layout.json` and try another line break before opening an editor.

## From preview to editable layers

The PNG shows the design. The **print** records the drawing and its inputs. For Night Bloom, the CLI uses that data to build editable vectors and text layers.

### Check the chosen version offline

Use `PRINT` from the scarlet preview or choose another preview’s `print.path`. Keep its directory intact. The print carries the options. Pass the same recipe and print together at each step.

```sh
creative-figma check-print --recipe night-bloom --print "$PRINT"
```

`check-print` checks the recipe against the saved drawing, layout and images. Look at `fidelity.warnings` for differences to inspect in Figma, such as text measurements or extra frames. At this stage `nativeVerified` is `false`. [How the adapter works and what it supports](docs/cape.md)

### Propose one poster

The commands below use **Figma Desktop on macOS**. Follow the [one-time setup](docs/local.md#one-time-setup) for permissions. Open a blank, single-page Design file named **My design**. Use a unique tab title. Set `KEY` to the file key from its trusted Figma URL. Run each command separately.

For **Chrome on macOS or Windows**, follow the [browser guide](docs/browser.md) to bind a disposable file in a dedicated profile. Skip Desktop setup and omit `--background-key` in Chrome. On macOS, [quiet background setup](docs/browser.md#work-without-dock-changes-on-macos) reuses a running dedicated browser. A stopped browser stays stopped unless the operator explicitly permits startup.

```sh
creative-figma setup --title "My design"
creative-figma read --title "My design" --file-key "$KEY" --once
```

Desktop setup may bring Figma forward once to import Creative Figma Bridge. Confirm the destination in the returned file index and set `PAGE_ID` to that page's ID.

```sh
creative-figma explore --title "My design" --destination "$PAGE_ID" \
  --recipe night-bloom --print "$PRINT" --background-key "$KEY"
```

`explore` reads the target and saves a proposal. The page is still empty. Supplying the print reuses the preview you chose.

**Starting with `explore`?** Omit `--print` on a new drawing like this one and the CLI automatically renders before connecting. Inspect `preview.imagePath` and reuse `handoff.recipe` and `handoff.print` on `apply`. For recipes that need the native API, see [`--native-only` and exceptions](docs/cape.md).

### Apply the plan and check the result

Check the file, page ID, recipe and intended changes. Set `ID` to `plan.operation`. In [Autonomous mode](#choose-how-the-agent-can-write), the default, the agent can apply the proposal directly. Anyone with file access may see the additions.

```sh
creative-figma apply --operation "$ID" --recipe night-bloom \
  --print "$PRINT" --background-key "$KEY"
creative-figma inspect --operation "$ID"
```

`apply` checks the live target, writes once and starts a fresh read-only check. The reader records native layers and PNGs. `inspect` shows the saved outcome offline. If confirmation is interrupted, [recover by reading](docs/recovery.md). Never replay the write.

| Chosen CAPE Render preview | Figma export · 77 editable layers |
| :---: | :---: |
| <img src="docs/readme/night-bloom-local.png" width="360" alt="Local preview of the scarlet Night Bloom poster."> | <img src="docs/readme/night-bloom-figma.png" width="360" alt="Export of the verified Night Bloom design in Figma."> |

Compare the **NIGHT BLOOM** lettering. The two engines measure type differently. The check verifies what the editor shows. Confirm cloud sync before closing a shared file.

## Give your agent the skill

Install the CLI first. Run `creative-figma guide` for the offline walkthrough, then pick one method per agent. The [Creative Figma skill](skills/creative-figma/SKILL.md) uses CAPE Render automatically for new drawings and leaves [your authorization mode](#choose-how-the-agent-can-write) unchanged.

**Claude Code**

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

Try this in a fresh session.

> Use Creative Figma CLI to design two original posters for a midnight jazz concert. Give one a bold typographic composition and the other an abstract illustration. Use the Blue Room and 12 June on both. Show me the local previews side by side and explain which reads better at a distance. Keep Figma closed.

<a name="keep-working-on-the-same-page"></a>

## Revise, derive and promote

Work directly with existing Figma layers. Run `creative-figma context --operation "$ID"` on a verified draft to find its baseline, frames and eligible layer IDs.

| Intent | Command | What changes after application |
| --- | --- | --- |
| Adjust a title or move a group | [`revise`](docs/revise.md) | The specified properties change in place. |
| Add another direction | [`explore --destination`](docs/explore.md) | New frames join the existing page. |
| Combine artwork from verified designs | [`explore --derive`](docs/derive.md) | The new composition contains editable copies of the pinned layers. |
| Keep the chosen design on an approved page | [`promote`](docs/promote.md) | An editable copy goes to a different page. All drafts remain. |

For example, to change one eligible layer's opacity, prepare a revision from the verified draft.

```sh
creative-figma revise --from "$ID" --baseline "$BASELINE" \
  --frame "$FRAME" --node "$NODE" --property opacity --value 0.8
```

Review the new proposal and apply it once using its own operation ID. For the next revision, use `context` on the last revision and refresh the review of its `parentOperation`.

### Combine existing artwork

For **Moon Pool**, a custom recipe combined the lettering from *High Tide* and the jellyfish from *Medusa Nocturna* into *Lunar Transit*. It reused 55 native layers.

<p>
  <img src="docs/readme/moon-pool.png" width="864" alt="High Tide's lettering and Medusa Nocturna's jellyfish appear together in Lunar Transit.">
</p>

To try a simpler arrangement, set `TITLE` to your file name and `HEADING` and `ILLUSTRATION` to two [verified source IDs](docs/sources.md). End the separate read session first. This proposal uses [stack-sources](examples/derive/stack.mjs) to place copies vertically on `PAGE_ID`.

```sh
creative-figma explore --title "$TITLE" --destination "$PAGE_ID" \
  --derive --sources "$HEADING,$ILLUSTRATION" --recipe stack-sources \
  --background-key "$KEY"
```

### Keep one pairing for multiple recipes

On Desktop, the [resident bridge](docs/local.md#resident-bridge) can stay paired across CLI restarts. Use the same key for each live proposal and write. The CLI checks pages by ID while you work in Figma. You can [hold the connection](docs/local.md#preparing-the-next-recipe) between rounds.

A [new Desktop connection](docs/local.md#when-a-new-connection-is-needed) can wait up to 30 seconds if Figma is in front or a menu is busy. If you see `pairing-deferred`, the pairing never started and nothing is queued. You can keep working.

## Choose how the agent can write

Run `creative-figma auth status` to check the mode for the current private CLI home. Use trusted recipes only. Native recipes can run with editor access.

| Mode | How it works |
| --- | --- |
| **Autonomous** · default | The agent uses `apply` in the paired Desktop file or configured Chrome target without pausing for approval. |
| **Scoped** | Restrict automatic writes to a file, an existing page or an author session. For example, `creative-figma auth scoped --file-key "$KEY" --minutes 30` allows work in one file for 30 minutes. |
| **Manual** | Run `creative-figma auth manual` to require a separate operator decision through `approve` for every write. |

[All three modes](docs/first-session.md#choose-an-authorization-mode) check the live target, issue a single-use permit for the exact proposal and verify the result independently. A preview or a checked print grants no write authority.

<a name="why-separate-the-commands"></a>

## Why CAPE?

*The CAPE Principle for Agentic Systems* starts from the **Effective Intelligence Hypothesis**.

> The effective intelligence of an agent is strongly shaped by the architecture of the environment in which it operates.

How many ideas can an agent try before the first change to a shared file? For Night Bloom, three colorways took three local renders. Only the chosen poster needed a Figma write.

- **Creative freedom.** Write your own drawing logic, share a decision across many shapes and make exceptions where the design calls for them.
- **Predictable execution.** Keep each experiment local. Name the file, page and chosen drawing in the proposal.
- **Independent verification.** Read back the actual layers and inspect the native export before relying on the result.

[CAPE Render](https://github.com/rcaferati/cape-render) can also run independently for local drawing, measurement and comparison. Creative Figma CLI adds the adapter, document checks and editable delivery. The renderer's [39 research records](https://github.com/rcaferati/cape-render/tree/main/research) document the experiments behind these choices, including where direct SVG was simpler.

<a name="beyond-the-sample"></a>

### Try another recipe

Run `creative-figma preview --recipe last-light` to compare two posters that share an observatory mark. The preview shows a snapshot of the component. Check font warnings before delivery.

<p>
  <img src="docs/readme/last-light.png" width="864" alt="Last Light cover and star chart with a shared observatory mark.">
</p>

---

[Changes in 0.2.2](CHANGELOG.md) · [First session](docs/first-session.md) · [Prints and limits](docs/cape.md) · [Desktop setup](docs/local.md) · [Chrome setup](docs/browser.md) · [Operation contract](docs/operations.md) · [Recovery](docs/recovery.md)

To uninstall the command, run `npm uninstall -g creative-figma`. This leaves the local journal, browser profile and Desktop plugin registration in place.

[Privacy notice](https://github.com/rcaferati/creative-figma-cli/blob/main/PRIVACY.md) · [MIT License](LICENSE)

This project has no affiliation with or endorsement from Figma.
