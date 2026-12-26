# Test the Desktop workflow from a clean checkout

[Overview](../README.md) · [Desktop setup](local.md) · [Chrome setup](browser.md) · [Last Light brief](../examples/last-light.md)

This walkthrough tests one-off manual approvals with the macOS Desktop plugin. For the default Autonomous workflow, see [first session](first-session.md#authorize-one-change). To test Chrome separately, follow the [browser setup instructions](browser.md#install-in-a-separate-home) with the same locally built archive. Run `npm test` and `npm run test:package` on each native OS, using `npm.cmd` on Windows. These offline tests cannot establish live support.

Start from a clean source checkout on macOS with npm, Node.js 22.13 or later, Swift command line tools, Accessibility permission and Figma Desktop with English menus. Use a disposable Design file on an account with edit access. Keep one operator and one bridge registration. This exercise stays local apart from Figma's normal document synchronization.

## Install an isolated package

From the checkout root, use the same Bash or zsh session throughout. The package, temporary compiler cache, bridge and receipts live in a new private directory. Keep its path for cleanup. Stop on errors.

```sh
umask 077
npm ci --ignore-scripts --no-audit --no-fund
RUN=$(mktemp -d /private/tmp/creative-figma.XXXXXXXX)
printf '%s\n' "$RUN"
mkdir "$RUN/app" "$RUN/tmp"
export TMPDIR="$RUN/tmp" CREATIVE_FIGMA_HOME="$RUN/home"
export npm_config_cache="$RUN/npm"
npm test
npm run test:package
ARCHIVE=$(npm pack --offline --ignore-scripts --silent --pack-destination "$RUN")
cd "$RUN/app"
npm install --offline --ignore-scripts --no-fund --no-audit --prefix "$PWD" "$RUN/$ARCHIVE"
CLI="$PWD/node_modules/.bin/creative-figma"
PKG="$PWD/node_modules/creative-figma"
RECIPE="$PKG/examples/last-light/posters.mjs"
"$CLI" --help
```

The two test commands use simulated editors. The remaining commands use the installed executable. No global installation, registry publishing or private design assets are needed.

## Make a disposable file

1. For a first-time import test, use a desktop profile with no **Creative Figma Bridge** registration. Leave **Plugins → Development → Hot reload plugin** off. An existing registration for another home can prevent this isolated package from connecting.
2. Create a new Figma Design file in Drafts with a unique title and room for three pages. This walkthrough uses **Last Light rehearsal**. On the first page make one normal, top-level frame named **Reference**. Give it a visible fill and one editable text child reading **Last Light**. A 360 × 240 frame and an available Inter font work well.
3. For the occupied destination test, add a second page named **Approved**. Place one top-level 720 × 960 frame there at (0, 0) with a visible label inside, such as **Previous event**. Keep all top-level entries as frames. If you skip this page, use the new-page alternative below.
4. The rehearsal assumes the page containing **Reference** is active for the initial index. Setup checks for a visible, unminimized, inactive main window with the file selected. Interactive pairing needs a visible editor notice.

## Check guided setup

With no registration, check that manual import reports `bridge-registration-required`, prints the manifest path and exits with **2** without opening a picker.

```sh
setup_exit=0
"$CLI" setup --manual || setup_exit=$?
test "$setup_exit" -eq 2
```

Run plain setup with no title argument. Monitor focus independently. Only the one-time import may bring Figma to the front. Check that the helper returns to the previous app when safe. If import stops, follow [manual recovery](local.md#manual-import-and-recovery) before continuing.

```sh
"$CLI" setup
```

Repeat setup with JSON output. Expect the existing registration to bypass the picker and leave Figma inactive.

```sh
"$CLI" setup --json
```

Expect exit **0**, the same manifest, `registration` set to `"existing"`, `probe.contentRead` false and `pairingRequired` true.

Confirm exactly one bridge responds, previous registrations are intact and no temporary Finder alias remains. In a separate clean profile, cancel an import during `setup --json` and check that `setup --manual` detects any existing registration before you import by hand. Reads, edits and verification must preserve the active app and the user’s view.

## Read the reference

Setup does not save the discovered title or start a reader. Supply the exact title you chose for the following commands.

```sh
TITLE='Last Light rehearsal'
```

Define this helper first, then invoke it on a line by itself. Enter the eight digits from the intended editor notice and press Return. The four reads run consecutively within the reader's 15-second idle limit. The helper uses the single reference frame in this fixture and stops on ambiguity.

```sh
read_rehearsal_reference() (
  set -e
  "$CLI" pair --title "$TITLE"
  printf 'Pairing code from the reference file > '
  IFS= read -r code
  printf '%s\n' "$code" | "$CLI" read --title "$TITLE" --pair-code - > index.json
  ref=$(node -e 'const a=require("./index.json").data.children
    if(a.length!==1 || a[0].name!=="Reference" || a[0].type!=="FRAME") throw Error("Check reference page")
    console.log(a[0].id)')
  for kind in text layers render
  do
    "$CLI" read "$ref" --title "$TITLE" --scope "$kind" > "$kind.json"
  done
  "$CLI" end-reads
)
```

```sh
read_rehearsal_reference
```

Check that the four receipts have the same session and consecutive read numbers. Inspect the reference text and the PNG in the render receipt's directory. Save the index and layer receipt IDs from this session together.

```sh
node -e 'for(const k of ["index","text","layers","render"]){
  const r=require("./"+k+".json")
  console.log(k,r.session,r.read,r.directory)
}'
cat text.json
INDEX=$(node -p 'require("./index.json").id')
LAYERS=$(node -p 'require("./layers.json").id')
```

## Draw and review

Review the [recipe](../examples/last-light/posters.mjs) as trusted code. It creates two editable posters and a shared component. Reversing the stack tests whether the chart can come first while the result still identifies the cover as frame A.

```sh
"$CLI" explore --title "$TITLE" --page "Creative directions" \
  --index "$INDEX" --reference "$LAYERS" --recipe "$RECIPE" \
  --options '{"reverse":true}' > draw-plan.json
cat draw-plan.json
```

The [approval example](../examples/approve.mjs) checks the saved proposal and delegates to `creative-figma approve`. At each write, first enter the writer's pairing code. Expect the approval prompt only after the writer verifies the live target and releases the desktop. Check the action, title, source, destination and full digest against the saved proposal. Only if you agree, enter the final 12 characters of the digest and press Return. The writer rechecks the live state before a permit can be issued. After the write, enter a fresh pairing code for the independent observer. Neither pairing code authorizes a write.

```sh
node "$PKG/examples/approve.mjs" "$CLI" "$PWD/draw-plan.json" "$RECIPE" > drawn.json
```

Each successful write should return `status: verified` in the JSON output. If interrupted, follow the recovery section before attempting any further write. Request another read-only review and enter its fresh code when prompted.

```sh
DRAW=$(node -p 'require("./draw-plan.json").plan.operation')
"$CLI" review --operation "$DRAW" > review.json
```

Inspect the receipt, both PNGs and `layers.json`. Confirm that `order` is the reverse of the reported frame IDs. The image files retain their logical order, with the cover in `frame-1.png`. Check the cover and chart both read 19:30. The following commands extract the named cover and its time layer from that exact review.

```sh
cat review.json
REVIEW=$(node -p 'require("./review.json").directory')
COVER=$(node -p 'require("./review.json").frames.find(f=>f.name==="A · The cover").id')
TIME_ID=$(node -p 'require(process.argv[1]).frames.find(f=>f.id===process.argv[2]).layers.find(n=>n.type==="TEXT" && n.name==="Time").id' "$REVIEW/layers.json" "$COVER")
"$CLI" revise --from "$DRAW" --baseline "${REVIEW##*/}" --frame "$COVER" --node "$TIME_ID" \
  --property characters --value '"Saturday, 19 September · 20:00"' > edit-plan.json
cat edit-plan.json
```

## Revise and promote

Check the time, original value, frame and layer before approving.

```sh
node "$PKG/examples/approve.mjs" "$CLI" "$PWD/edit-plan.json" > edited.json
```

Inspect the [revision comparison](revise.md). Only the cover time and its derived measurements should differ. Check that `pixels.outsidePixels` is zero and that the chart still reads 19:30. Use the verified revision receipt as the baseline for approval.

```sh
cat edited.json
REVISION=$(node -p 'require("./edited.json").operation')
AFTER=$(node -p 'require("./edited.json").directory')
```

Choose one destination. For the existing page, check its ID in the original index. This proposal needs an observer code to inspect the previous event.

```sh
DEST=$(node -p 'require("./index.json").data.pages.find(p=>p.name==="Approved").id')
"$CLI" promote --from "$REVISION" --baseline "${AFTER##*/}" --frame "$COVER" \
  --destination "$DEST" > copy-plan.json
```

If you skipped the second page, prepare this alternative instead.

```sh
"$CLI" promote --from "$REVISION" --baseline "${AFTER##*/}" --frame "$COVER" \
  --new-page "Approved" > copy-plan.json
```

Review the intended placement and destination. The existing page should retain its previous frame with the new copy to its right. An empty page starts at (0, 0).

```sh
cat copy-plan.json
PROMOTION=$(node -p 'require("./copy-plan.json").plan.operation')
node "$PKG/examples/approve.mjs" "$CLI" "$PWD/copy-plan.json" > copied.json
```

Inspect the local journal. Reconcile once more with a fresh observer code to check that an additional read leaves the copy count unchanged.

```sh
"$CLI" promote --status "$PROMOTION"
"$CLI" reconcile --operation "$PROMOTION" > observed.json
```

Compare `observed.json` with the verified result. Require one approved copy, a distinct ID for each copied layer, zero changed pixels, the original instance link and overrides, unchanged reference and editor view, and both original alternatives. On the occupied page require one previous entry in the same position. Keep the PNGs, ID mapping and journal with the tested archive. The receipts cover local observations. They cannot prove cloud persistence.

## Recover and remove

Before removing the private home, run `"$CLI" status` and `"$CLI" history`. Keep the journal for any unresolved attempt and follow the [recovery guide](recovery.md). Never rerun a write to obtain a missing confirmation.

- If pairing fails, check the resident and original journal first. A `pairing-deferred` result leaves nothing queued. Never force a launch or replay a write for a missing receipt.
- For confirmed creation with a missing review, run `"$CLI" review --operation "$DRAW"`. For an issued revision, take its operation ID from `edit-plan.json` and use [read-only revision verification](revise.md#recover-without-another-assignment). Preserve the recovered verified JSON before continuing.
- For an issued promotion, use the status and reconcile commands above. A missing copy can arrive later. Stop if unresolved. See [promotion recovery](promote.md#recover-without-copying-again).

End reads and keep the archive and private evidence until all issued operations are accounted for. Remove only the registration created for this session from the Figma development plugin list. Then uninstall the local executable.

```sh
"$CLI" end-reads
npm uninstall --offline --ignore-scripts --no-fund --no-audit --prefix "$RUN/app" creative-figma
cd "$HOME"
printf 'Private rehearsal directory %s\n' "$RUN"
unset CREATIVE_FIGMA_HOME npm_config_cache TMPDIR
```

After retaining the records you need, remove only the printed rehearsal directory and dispose of the temporary Figma file. Close the rehearsal shell to return to your usual environment.
