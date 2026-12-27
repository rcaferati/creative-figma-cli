# Operation contract

[Project introduction](../README.md) · [Worked session](../examples/last-light.md)

The `creative-figma` npm package provides the `creative-figma` command. **Creative Figma Bridge** is the companion plugin for [Figma Desktop](local.md). In [Chrome](browser.md), the CLI uses a private worker and separate home. Both paths share [drawing and review](explore.md), [single and coordinated revisions](revise.md) and [promotion with read-only reconciliation](promote.md). A reusable reader cannot invoke any writer. Check the Chrome usage limits before any live work.

## One file, explicit targets

The [first session guide](first-session.md) explains the authorization modes. Proposals return `plan` and `digest` plus CLI navigation fields `nextActor` and `next`. Only the plan is hashed. Successful commands emit JSON on stdout, with interactive prompts on stderr. Help and human-readable setup are text. For automation, `setup --json` still attempts the [one-time import](local.md#one-time-setup), which may bring Figma to the front. Use `setup --manual --json` to skip the picker. A `next` string is guidance for a person or agent. Never execute returned strings as shell code.

Keep each operation within one expected document. A draft is an editable batch of frames identified by operation, page and layer IDs. Multiple batches may share a page. A revision is the exact state reviewed, including structure, relevant properties and inherited choices such as instance overrides. A promotion copies the chosen frames to a named new page or an existing page identified by ID. It leaves the drafts available.

On Desktop the launcher checks the desktop context and Creative Figma Bridge checks identity inside the file. In Chrome, bind the exact HTTPS origin, file key, unique tab and live editor context. Keep the browser workspace and file key in the proposal digest. Check the target and capabilities again during dispatch. A matching title, the current selection or a screenshot cannot substitute for those checks. If the host cannot establish identity, return a diagnostic before mutation.

| Operation | Inputs | Allowed document effect | Return to the caller |
| --- | --- | --- | --- |
| `setup` | Selected Design tab or explicit target | None. Prepare the local bridge and probe the connection. Use `--manual` to skip automatic registration. | Readiness and next steps. No pairing or write approval |
| `setup --browser` | Dedicated home, optional file key and title | None. Launch Chrome for sign-in or bind an editor. Only explicit `--open` may open a missing file by key. | Connection, binding and capability check |
| `browser status`, `browser stop` | Dedicated home | None. Check the active owner or close its idle profile. | Live status or shutdown confirmation |
| `health` | Project binding | None. Check prerequisites without dispatching the plugin. | Readiness, missing requirements and uncertainty |
| `resident hold`, `resident release` | UUID of a detached managed Desktop resident paired by key | None. Extend or release the idle window while preparing another recipe. | Connection status and `creativeHoldUntil` when held. No write authority |
| `session-status` | Persistent session UUID | None. Query the owning worker. | Connection state, reconnect count, deadlines and remaining reads where applicable |
| `reconnect` | Same persistent session UUID | None. Replace or await the idle transport, preserving the original pairing and deadlines. | A fresh authenticated idle connection or a refusal |
| `read` | Explicit reference and scope | None. No script execution. | Observed identity, requested text, layers or image and scope of evidence |
| `focus` | An operation or a saved read receipt, optional frame, node, exact name or revision change | None. Uses the local journal or verified read files. | [A compact list or one scoped target](sources.md), with ambiguity reported explicitly |
| `auth` | `status`, `autonomous`, `scoped`, `manual` or `revoke` | None. Inspect or configure local write authorization. | Current mode and limits |
| `explore` | Existing page ID or explicit new page name, trusted drawing recipe and data, optional [native derivation](derive.md) from pinned sources | Propose editable candidates on the target page. Preserve its existing layers. | Local proposal and digest |
| `apply` | Proposal ID, trusted recipe for a drawing, optional background key or existing author session | Apply the exact proposal under Autonomous or Scoped after live verification. | Verification result, refusal or interruption details |
| `approve` | Proposal ID, trusted recipe for a drawing, optional background key or existing author session | Check the live target before requesting a decision. Only the approved proposal can proceed after a second check. | Verification result, refusal or interruption details |
| `revise` | Exploration ID, review directory and either one assignment or an ordered JSON list | Propose values for matching draft layers. A partial write requires read-only reconciliation. | Local revision proposal and digest |
| `promote` | Verified exploration or revision, ordered frame IDs and destination | Propose editable copies of the selected designs. Preserve prior entries and drafts. | Local promotion proposal and digest |
| `reconcile` | Issued exploration, revision or promotion ID | No document writes. Read the affected state and record local evidence. | Verified outcome, discrepancy or unresolved result |

A preview or report is a view of evidence. Rebuilding one must never repeat the underlying write. Make concise structured output available to scripts and a readable summary available to people. Keep large artifacts in a private local directory with explicit paths in the result.

## A write has a beginning and an end

1. **Describe the change.** Identify the file, action, target, expected state, permitted effects and protected state. Use a new operation identity. Give the user a way to inspect the intended effect.
2. **Verify the live target.** Pair the writer or use the existing author session. Check the proposal against the current document. Require Desktop helper release on macOS Desktop or verified browser binding on Chrome. This preflight carries no write authority. A failure ends the request before authorization.
3. **Authorize one proposal.** Bind the operation, effects, digest and expiry to a single use. [Autonomous](first-session.md#choose-an-authorization-mode) is the default for the configured workspace. Scoped checks the active file, page or author session limit. In Manual, the [operator or trusted host](explore.md#authorize-and-draw) reviews this exact change. Pairing and verification never issue a permit on their own.
4. **Recheck before issuing a permit.** Load any fonts the revision requires and capture the live state again. Reject changed targets, expired or revoked authorization, conflicting edits, missing resources and spent proposals. A narrower edit can preserve unrelated changes if its dependencies still match. A promotion requires the complete reviewed candidate to match.
5. **Apply within scope.** Keep the review page separate. Preserve requested layer order even if assets arrive out of order. Claim ownership of new objects before moving them. Never silently change the requested composition to fit a destination.
6. **Observe again.** Read the actual result. Compare it against the authorized brief and the predicted change independently of the write response. Record missing evidence and unexpected effects. Preserve the information needed to reconcile an interrupted operation.

Rechecking reduces the window for conflicting changes. A separate check and mutation do not establish atomicity. Test conflicts during the write as well as before it.

## What the reviewer should see

| Question | Evidence |
| --- | --- |
| Did the requested version arrive? | File and destination identity, ordered source and copy IDs, reviewed baseline and fresh layer comparison. Account for new IDs and parent-relative placement. |
| Can I still edit it? | Text nodes, layer order, nested structure, component links and overrides where used. A flattened image fails even if it looks identical. |
| Does it look right? | Before and after renders, missing fonts, changed regions and possible clipping. A human judges composition. Rendering differences need inspection. |
| What else changed? | Protected references and siblings, prior approved entries, observed selection and view, and any gaps in the operation trace. A matching endpoint alone cannot establish continuous protection. |
| What can I safely do next? | Outcome, unresolved conditions, scope of verification and the next safe read. Evidence of success grants no new write authority. |

## When a confirmation disappears

Record the operation locally before dispatch. Keep an operation reference on a new draft or copy where possible. An operation ID helps locate evidence. It does not by itself guarantee a single effect.

| Evidence | Response |
| --- | --- |
| Refused before any effect and the attempt cannot still execute | Explain the refusal. Correct the cause and seek authorization for a new attempt if needed. |
| One matching result and a trustworthy checkpoint | Verify the existing result. Record it as reconciled without another mutation. |
| Empty read while the original might still arrive, conflicting copies, missing checkpoint or unexpected edit | Report the outcome as unresolved. Keep evidence, stop dependent writes and inspect again. No automatic replay or destructive cleanup. |

If the person takes over, stop further dispatch. Work already executing may finish. Never move the user's focus or selection back over their own change. Reconcile any outstanding operation separately.

Use [local inspection and read-only reconciliation](recovery.md) for all three write types. `reconcile --operation` looks up the issued operation and launches only its observer. The more specific [review](explore.md#verify-and-recover), [revision verification](revise.md#recover-without-another-assignment) and [promotion status](promote.md#recover-without-copying-again) commands remain available.

## Trusted code and its limits

The creative path accepts trusted local recipes and an optional drawing library. The standard revision and promotion paths accept structured data only. Keep the receiver local and short-lived. Never execute source supplied by a read response or a remote peer.

In a document resident on keyed Desktop or [dedicated Chrome](browser.md#several-recipes-in-the-same-editor), the private host checks each trusted recipe against its proposal hash and runs the draw in a fresh QuickJS WebAssembly environment. The paired editor receives typed operations and returns native Figma measurements. No recipe JavaScript is sent to that editor. Each draw has its own handles. Unsupported operations stop without a fallback or replay. Use the [recipe API](explore.md#write-a-recipe) and inspect any interrupted operation before continuing.

Treat recipes as trusted code on every backend. Direct access to the editor API can exceed the intended scope. Static checks and drawing helpers cannot contain hostile code. Test recipes in disposable documents and review the helpers they use.

The CLI trusts the local account, installation, approval host and authorized code. Chrome runs in a dedicated signed-in profile. Protect it like a credential. Keep policy changes and manual decisions outside the proposing agent's control. Another process controlling the same account can supply input or modify files. Receipts cannot guarantee tamper resistance, invisible intermediate states, rollback or server synchronization.
