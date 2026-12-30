# Creative Figma CLI changes

## 0.2.2

- **Keep projects separate.** On macOS, keyed Desktop commands find the registered bridge across workspaces. Each document can keep its own reader or author. A new writer rejects conflicting file keys before pairing. Existing approvals and operation records stay in their original private home.
- **Protect interrupted work.** A new proposal cannot evade a pending write by changing how it connects. When independent evidence identifies the affected page and confirms its membership, unrelated work can continue on another existing page in the same file. The incomplete append stays protected. Missing or contradictory evidence keeps the broader hold. [Recovery instructions](docs/recovery.md) use the correct keyed read.
- **Keep editing verified work.** After an interrupted append, you can revise a separate, verified drawing or promote its original or revised frames to another unaffected page. The CLI checks the saved review, component dependencies and destination without repeating the interrupted write.
- **Respect the current view.** Before a temporary tab change, Desktop checks whether an inactive editor is covered and whether the requested title conflicts with a known key. The helper checks restoration on failure and stops navigating if it loses coverage. A cold launch on another macOS Space waits for a reachable editor within the availability window.
- **Keep working connections available.** Detaching a session can complete while another command waits. Expired handoffs preserve the current reader. Cold helper startup observes the same deadline, and a confirmed tab restoration survives cancellation.
- **Verify translated copies.** Native promotions can account for bounded raster differences along translated edges after editable layers, geometry and placement match. Reports preserve the measured differences.

## 0.2.1

- **Bundled CAPE Render 0.1.1.** Local previews and drawing proposals reuse the same background engine as standalone renders on macOS. Each drawing keeps its own evaluation and context.
- **macOS setup change** · [Install the engine once](docs/cape.md#macos-previews) for previews, including when upgrading from 0.2.0. The bundled installer supports Apple silicon. No standalone npm package is required.
- [Background editor setup on macOS](docs/browser.md#work-without-dock-changes-on-macos) reuses a running dedicated Chrome session. A stopped browser returns `browser-standby-required` unless the operator explicitly allows a launch with `--allow-dock`. This affects editor setup only. Local previews work with the editor closed.

## 0.2.0

- **See the design before opening Figma.** CAPE Render 0.1.0 comes with the CLI. Run `creative-figma preview --recipe night-bloom` and open `imagePath`.
- **Use one recipe for preview and delivery.** Pass the recipe and its saved print to the [editable handoff](docs/cape.md). `check-print` checks local evidence and reports adaptation details before any editor connection.
- **Keep the work editable.** Revisions, native derivations, verification and promotion continue to use the editor directly. Use `explore --native-only` for trusted drawings that require the native API.
- **Continue working on the same page.** A new drawing can target an existing page by ID or an explicitly named new page. A new page can coexist with earlier work. Use `--blank` to require a blank file.

Local previews require Chrome. Font metrics and some transforms may differ in the editor. Review the native output before relying on it. A local print carries no write authority. Every write still requires a matching proposal and an independent read.
