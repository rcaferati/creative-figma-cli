# Creative Figma CLI changes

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
