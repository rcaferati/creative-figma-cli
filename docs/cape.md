# Using a local CAPE Render print

Start a new drawing without opening Figma. Creative Figma CLI bundles CAPE Render 0.1.0. Only the standalone commands require a separate `cape-render` install. Local rendering uses Chrome in a temporary headless profile. Set `CAPE_RENDER_CHROME` to its absolute executable path if needed. Use `night-bloom` as `RECIPE` for a bundled example, or set it to a trusted recipe path.

```sh
creative-figma preview --recipe "$RECIPE"
```

Inspect `imagePath`. Use `--agent` to receive image blocks or `--agent --frame 2` to inspect a specific frame. Each run gets a fresh directory in a private directory beside the CLI home (by default `~/.creative-figma-previews`) unless you specify a new `--out DIR`. Keep it intact through verification. Local-only work can stop here. Use the exact `print.path` as `$PRINT` for an editable handoff. A matching standalone `cape-render "$RECIPE" --agent` print also works.

For a new drawing, a direct `explore` also renders before connecting. Use `preview.imagePath` for review and `handoff.recipe` and `handoff.print` for application. Explicit prints skip the extra render. Native derivations, reference receipts, single-node references, revisions, promotions and recovery keep their existing workflows. For recipes requiring native-only capabilities, use `explore --native-only`. No rendering step authorizes a write.

```sh
creative-figma check-print --recipe "$RECIPE" --print "$PRINT"
```

This offline command checks the local source, stored print, manifest, layout and PNG digests. The compiled hash identifies the native execution input. The check cannot authenticate externally supplied files, grant write permission or guarantee native fidelity. Use only your own trusted local artifacts.

For an intended new page, use the usual binding and workflow with `creative-figma explore --title "$TITLE" --page "$PAGE" --recipe "$RECIPE" --print "$PRINT"`. A drawing without reference layers can use a new page in a populated file. The proposal pins the verified index and rejects an existing page name. Add `--blank` only to require an empty single-page file. To add to an existing page, use `--destination PAGE_ID` instead of `--page`. Pass that same pair on `apply` or `approve` when required. Options and ordered source IDs come from the print. The normal live reference, authorization, effect and verification checks remain in force. A source ID alone is never a layer snapshot or authority. Treat `--children` as a preview selection. The proposal still creates all returned roots. Inspect the reported root count.

## Reading the result

Layer recipes execute unchanged. For SVG-inspired recipes a fixed QuickJS program reconstructs editable layers from data. The adapter reads the print before a proposal. It has no authority to apply one.

- Relative commands, repeated coordinates, shorthand curves and smooth curves become absolute line or cubic segments. Elliptical arcs become tangent-matched cubics in spans of at most 45 degrees.
- Groups with no explicit dimensions become unclipped frames enclosing the oriented children and strokes. Children retain their position in the artwork. Text uses its local measured box for planning and native dimensions for anchoring.
- Nested scale, reflection, rotation and skew use [Figma's unit-column transforms](https://developers.figma.com/docs/plugins/api/properties/nodes-relativetransform/). Nonuniform scale on text, strokes, images and rounded rectangles can add one transparent, editable basis frame per affected layer. Overlapping top-level canvases move apart by 50 units.
- Keep every output file together. The CLI accepts inline v1 prints and v2 manifests containing up to 32 ordered SHA-256 checked parts of 512 KiB each. The program batches up to 128 rows, targeting 256 KiB per batch. A single larger row travels alone.
- Read `fidelity` on a check or `printFidelity` during a proposal. Warnings flag native text metrics, extra frames, approximations, relocated roots and local notices for inspection. They grant no permission and do not interrupt local iteration. A successful check says `nativeVerified: false`. Verify the live result independently after any authorized write.

Missing or modified evidence, singular transforms, invalid paths, missing clip dimensions and unsupported geometry stop conversion. Inspect the one-based `element` when supplied. The current ceilings are 9,999 layers including extra frames, depth 128, 500,000 path segments, 2 MiB of normalized path data per vector and 12 MiB of generated program data. Ordinary source recipes still have a 1 MiB limit. Guest memory, runtime and traffic limits remain in force. Large jobs can reach these limits earlier. The local render remains available.
