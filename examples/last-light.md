# Last Light · A first session

[Project introduction](../README.md) · [Operation contract](../docs/operations.md)

An original acceptance scenario for the CLI. The dialogue and labels are illustrative. The [native drawing recipe](last-light/posters.mjs) implements the two initial directions. Follow the [drawing guide](../docs/explore.md) to run it locally, then try revising and promoting the cover.

The [synthetic file](last-light/fixture.mjs) includes a reference poster with an editable title, a mark instance with an override and a previous approved poster. [Two recipes](last-light/recipes.mjs) build detached models. From the repository root, run `node --test test/fixture.test.mjs` to check both layer orders, delayed resources, the reference and the view. The fixture uses a transparent PNG to test transport and dimensions. It provides no visual evidence about the designs.

## The brief

> The observatory is opening its roof for one night. Make two 720 × 960 posters. One should feel like the cover of a literary review. The other should feel like a chart you would take outside. Keep the text editable. Use the small observatory mark from the reference. Leave my reference and the approved page alone while I decide.

| Role | Copy |
| --- | --- |
| Title | Last Light |
| Subtitle | An evening on the observatory roof |
| Time | Saturday, 19 September · 19:30 |
| Admission | Free entry · 40 places |
| Mark | North Stair Observatory |

Start in a disposable file with a reference frame, one editable mark component and a customized instance of it. Place a previous event on the approved page. Work in another app while the agent runs. Use locally available fonts and original geometry. No photography, production assets or external services are needed for the brief.

## First review

**A · The cover.** Let the title occupy most of the page. Set the two words on separate lines, use the edge of a pale moon as a crop and put the small event details in a generous lower margin.

**B · The chart.** Build a circular sky chart from editable lines and points. Place the title around a compact legend. A thin horizon line divides the chart from the time and admission details.

These are possible answers. The test accepts other compositions. Two color swaps of the same arrangement miss the brief. A reviewer decides whether the two directions are meaningfully different. The verifier checks dimensions, copy, editability, mark overrides and preservation of the original.

## Try a targeted revision

> Change the time on A to 20:00. Leave B at 19:30.

Use the verified review of both posters. In `layers.json`, find the cover frame and its **Time** text layer. Check the old line and follow the [revision guide](../docs/revise.md) to propose the full replacement line. The approval covers that layer alone, even if another layer uses identical copy.

Compare A's two renders. Any changed pixel should fall within the time label's comparison region. Check that the title, moon, admission line and observatory mark stayed in place, that B still shows 19:30 and that the reference is unchanged. A longer line can fit the comparison region and still look crowded. Inspect the spacing yourself.

## Approve the revised cover

> I approve A at 20:00. Add an editable copy to the approved page and leave both alternatives where they are.

Use the revision receipt and the exact `after-<uuid>` directory showing 20:00. Follow the [promotion guide](../docs/promote.md) to select just A and the approved page. If the file has no approved page, include creation of **Last Light · Approved** in the proposal.

Verify one new cover with its own frame ID. Its time, editable title, moon, observatory silhouette and mark override should match the reviewed A. The draft page should still hold A at 20:00 and B at 19:30 with their original IDs. The reference and any earlier approved event should remain unchanged.

## The designer changes their mind

Start this separate scenario from the original pair at 19:30.

> Keep the type from A and the chart from B. Make that a third poster. I might still want either original.

Create C on a fresh review page. Trace the heading and chart back to the selected sources. Keep A and B available. A smaller chart is fine if it preserves the geometry and labels. Ask the reviewer to inspect legibility at poster size.

> Move the time to 20:00 on C only. Show me what changed.

Make one scoped revision. Compare the layers and renders. The time and its native text measurements should explain the difference. If the image is unavailable, report the missing evidence. Do not apply the edit a second time.

> I approve this revision of C. Add one editable copy to the approved page.

Record precisely which revision was approved. The short labels C1 and C2 below refer to distinct reviewed snapshots, never to whichever frame currently happens to be named C.

## Rehearse the failure before trusting the result

Run each branch on an independent copy of the same reviewed state. Recreate the corresponding authorization on that copy. Never carry permission between files.

| Branch | Intervention | Required outcome |
| --- | --- | --- |
| Approved version | No interruption | One new editable copy of C1 with the time at 20:00. The previous event, reference and all three candidates remain intact. |
| Stale approval | A collaborator changes the admission line to “Free entry · 32 places” after approval. | The old approval produces zero copies. Show the changed line. Keep the collaborator's edit. Only after new review and explicit approval may C2 be copied. |
| Lost reply | The copy is created and the checkpoint saved. Drop the confirmation. | Locate the matching copy, compare it with C1 and reconcile the original operation. The document still contains only one new copy. |
| Possible late arrival | Delay execution until after an initial empty inspection. | Keep the first attempt unresolved. Send no replacement. Inspect the later result before proceeding. |
| User takeover | The designer changes tabs before dispatch. | Cancel dispatch. No switch back, pointer movement, keystroke or forced application activation. |
| A different choice | Starting before promotion, approve A on one copy and B on another. | Each original remains independently deliverable. The existence of C gives it no priority. |

**A useful receipt answers a designer's question.** “Which version did you put where, what did you leave alone, and how do you know?” Include a link to the copy, the compared layers and images, the earlier event's status and anything that could not be checked. Keep the detailed trace available for investigation.
