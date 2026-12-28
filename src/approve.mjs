// Manual approval and policy-based application share the same validation,
// live preflight, per-operation permit and mandatory independent observer.
import { randomBytes } from 'node:crypto'
import { readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import * as desktop from '../desktop/mac.mjs'
import { validKey } from './browser-home.mjs'
import { automaticAuthorization } from './authorization.mjs'
import { backgroundBinding, check } from './commands.mjs'
import { codeFromEditor } from './explore.mjs'
import { inspect } from './journal.mjs'
import { digest, home, privateDir } from './local.mjs'
import { resolveRecipe } from './onboarding.mjs'
import { kinds } from './outcomes.mjs'
import { read, recipe, uuid } from './plan.mjs'
import { runReadyWrite } from './ready-write.mjs'

const effects = {
  explore: 'create-one-new-draft-page',
  revise: 'set-one-property',
  promote: 'append-editable-copies'
}

function proposal(root, { operation, recipe: input, session }) {
  const { action, status } = inspect(root, operation)
  check(status === 'prepared', 'operation-not-prepared')
  const group = privateDir(join(privateDir(root), kinds[action].folder))
  const dir = privateDir(join(group, operation))
  const { plan, digest: hash } = read(join(dir, 'plan.json'))
  check(plan.version === 1 && plan.action === action && plan.operation === operation &&
    plan.effect === (action === 'revise' && Array.isArray(plan.edit) ? 'set-coordinated-properties' : action === 'explore' && plan.appendTo ? 'append-draft-frames' : effects[action]) && digest(JSON.stringify(plan)) === hash, 'plan-changed')
  check(Date.now() < Date.parse(plan.expiresAt), 'approval-expired')
  let file
  if (action === 'explore') {
    check(session === undefined, 'unexpected-options')
    check(input, 'recipe-required')
    file = resolveRecipe(input)
    const stat = statSync(file)
    check(stat.isFile() && stat.size <= 1024 * 1024, 'invalid-recipe-size')
    // recipe() checks syntax and hashes bytes without executing the recipe.
    check(recipe(file).sha256 === plan.recipeHash, 'recipe-changed')
  } else check(input === undefined, 'unexpected-options')
  return { plan, hash, file }
}

// Quote user-authored content, including terminal controls and bidi overrides.
const quote = value => JSON.stringify(value).replace(/[\x7f-\x9f\u2028\u2029\p{Cf}]/gu,
  char => '\\u{' + char.codePointAt(0).toString(16) + '}')

function summary({ plan, hash, file }, verifiedAt, session, backgroundKey) {
  const browser = plan.binding?.backend === 'browser'
  const lines = ['Creative Figma CLI · Review one write', 'Operation  ' + plan.operation,
    'Backend    ' + (browser ? 'Chrome · Figma Design' : 'Figma Desktop'),
    ...(browser ? ['File key   ' + quote(plan.binding.fileKey)] : []),
    'Preflight  Verified at ' + quote(verifiedAt) + (browser ? '. Browser target checked.' : '. Desktop released.') +
      ' No write authorized yet.',
    'Document   ' + quote(plan.title), 'Effect     ' + plan.effect.replaceAll('-', ' ')]
  lines.push('Collaborators with file access may see this change. The CLI preserves the current view. Navigation during a write can interrupt it.')
  if (plan.action === 'explore') {
    lines.push(plan.appendTo ? 'Append to  ' + quote(plan.page) + ' (' + plan.appendTo + ')' : 'New page   ' + quote(plan.page), 'Index      ' + quote(plan.index),
      plan.sources ? 'Sources    ' + plan.sources.length + ' / receipt ' + quote(plan.reference)
        : 'Reference  ' + (plan.referenceId === null ? (plan.appendTo ? 'None (append)' : plan.independentPage ? 'None (new page, file index pinned)' : 'None (blank start)')
          : quote(plan.referenceId) + ' / receipt ' + quote(plan.reference)),
      'Recipe     ' + quote(file), 'SHA-256    ' + quote(plan.recipeHash),
      'Options    ' + quote(plan.options),
      'Review the recipe before approving. It runs as trusted plugin code with access to the document.',
      plan.appendTo ? 'Preserve every existing layer. Add frames after the existing roots.' : 'Keep the original pages and source layers unchanged.')
  } else {
    lines.push('Source     ' + quote(plan.page) + ' (' + quote(plan.pageId) + ')',
      'Review     ' + quote(plan.from ?? plan.parentOperation) + ' / ' + quote(plan.baseline))
    if (plan.action === 'revise') lines.push('Keep every other layer property and protected source unchanged.')
    if (plan.action === 'revise' && Array.isArray(plan.edit)) {
      lines.push('Assignments ' + plan.edit.length + ' in order. A failure can leave a partial edit.',
        'No automatic replay or rollback. Reconcile by observation.')
      for (const [i, { frame, node, name, property, before, value }] of plan.edit.entries()) {
        lines.push('  ' + (i + 1) + '. ' + quote({ frame, node, name, property, before, after: value }))
      }
    } else if (plan.action === 'revise') {
      const { frame, node, name, property, before, value } = plan.edit
      lines.push('Frame      ' + quote(frame), 'Layer      ' + quote(node) + ' ' + quote(name),
        'Property   ' + quote(property), 'Before     ' + quote(before), 'After      ' + quote(value))
    } else {
      const { create, name, id } = plan.destination
      lines.push(create ? 'New page   ' + quote(name) : 'Append to  ' + quote(name) + ' (' + quote(id) + ')',
        'Keep the original drafts and existing destination layers unchanged.')
      for (const { source, name, width, height, x, y } of plan.picks) {
        lines.push('Copy       ' + quote({ source, name, width, height, x, y }))
      }
    }
  }
  if (plan.derive && plan.action === 'explore') {
    lines.push('Derive     Native copies from every listed source into the new draft only. Preserve originals.')
  }
  if (plan.sources) {
    for (const pin of plan.sources) {
      lines.push('Protected  ' + quote(pin.target) + ' / ' + quote(pin.path.map(step => step.name)) +
        ' / ' + quote(pin.layerCount) + ' layers / ' + quote(pin.sha256))
    }
  }
  lines.push('Expires    ' + quote(plan.expiresAt), 'Digest     ' + hash)
  if (browser) {
    if (session) lines.push('Session    ' + session)
    lines.push('A fresh read-only observer will check the result in the bound browser file.')
  } else if (session) {
    lines.push('Session    ' + session,
      'Confirm this author session is paired to the intended document. A fresh read-only task in the same plugin will verify the write.')
  } else if (backgroundKey) {
    lines.push('The independent observer will pair in the background after the write.')
  } else {
    lines.push('After the write, enter a fresh code from the intended editor to pair the independent observer.')
  }
  return lines.join('\n')
}

// Check the POSIX terminal's nonblocking descriptor, including unread bytes
// that have not yet reached Node's stream buffer.
function emptyTerminal() {
  try { readSync(process.stdin.fd, Buffer.alloc(4096)) }
  catch (error) { return error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK' }
  return false
}

async function confirm(prompt, { plan, hash }, signal, purpose = 'authorize this one write') {
  const expires = Date.parse(plan.expiresAt)
  signal.throwIfAborted()
  check(Date.now() < expires, 'approval-expired')
  // Windows console readSync can block. Bind its one answer to a fresh
  // challenge that did not exist while the operator was waiting for preflight.
  const windows = process.platform === 'win32'
  check(!process.stdin.readableLength && (windows || emptyTerminal()), 'approval-declined')
  const challenge = windows ? randomBytes(6).toString('hex') : ''
  const instruction = challenge
    ? 'Type ' + challenge + ', a space and the last 12 characters of the digest'
    : 'Type the last 12 characters of the digest'
  const expected = (challenge ? challenge + ' ' : '') + hash.slice(-12)
  process.stdin.ref?.()
  const lines = createInterface({ input: process.stdin, terminal: false, signal })
  let timeout
  try {
    const answer = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('approval-expired')), expires - Date.now())
      lines.once('line', resolve)
      lines.once('close', () => resolve(null))
      process.stderr.write(prompt + '\n' + instruction + ' to ' + purpose + '. Press Return alone to cancel.\n> ')
    })
    signal.throwIfAborted()
    check(Date.now() < expires, 'approval-expired')
    check(answer === expected, 'approval-declined')
  } finally {
    clearTimeout(timeout)
    lines.close()
    process.stdin.unref?.()
  }
}

export async function confirmPolicy(prompt, hash) {
  check(process.stdin.isTTY && process.stderr.isTTY, 'authorization-terminal-required')
  const plan = { expiresAt: new Date(Date.now() + 60000).toISOString() }
  return confirm(prompt + '\nDigest     ' + hash, { plan, hash }, new AbortController().signal, 'change this policy')
}

export const approveCommand = (args,checked) => executeCommand(args, false,checked)
export const applyCommand = (args,checked) => executeCommand(args, true,checked)

async function executeCommand(args, automatic,checked) {
  const { tokens, values } = parseArgs({ args, tokens: true, allowPositionals: false,
    options: { operation: { type: 'string' }, recipe: { type: 'string' }, session: { type: 'string' },
      'background-key': { type: 'string' } } })
  check(tokens.every(t => t.kind === 'option') && Object.keys(values).length === tokens.length, 'unexpected-options')
  if (!automatic) check(process.stdin.isTTY && process.stderr.isTTY, 'approval-terminal-required')
  const { operation, session } = values
  check(session === undefined || values['background-key'] === undefined, 'unexpected-options')
  if (session !== undefined) check(uuid(session), 'invalid-author-session')
  const { backgroundKey } = backgroundBinding(values['background-key'])
  const root = home()
  const review = proposal(root, values)
  if(checked) {
    const p=review.plan
    const ids=p.sources?.map(s=>s.target) ?? (p.referenceId ? [p.referenceId] : [])
    check(p.action==='explore' && !p.derive && p.recipeHash===checked.executionHash &&
      digest(JSON.stringify(p.options??{}))===checked.optionsHash &&
      digest(JSON.stringify(ids))===checked.idsHash,'print-plan-mismatch')
  }
  const binding = review.plan.binding
  if (binding !== undefined) {
    check(binding?.backend === 'browser' && validKey(binding.fileKey) && uuid(binding.workspace), 'invalid-write-preflight')
    check(!backgroundKey, 'unexpected-options')
  }
  const pinned = automatic && automaticAuthorization(root, review.plan, { session, backgroundKey })
  const controller = new AbortController()
  const cancel = () => controller.abort(new Error('operation-cancelled'))
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const started = Date.now()
    let prompted = false
    return await runReadyWrite(root, { operation, recipe: review.file, session, backgroundKey },
      { driver: desktop, codeFromEditor, signal: controller.signal }, async (ready, signal) => {
        signal.throwIfAborted()
        const verified = Date.parse(ready?.verifiedAt)
        const targetVerified = binding
          ? ready?.backend === 'browser' && ready.browserVerified === true && ready.desktopReleased === undefined &&
            isDeepStrictEqual(ready.binding, binding) && ready.target === review.plan.title &&
            ready.expiresAt === review.plan.expiresAt && ready.effect === review.plan.effect
          : ready?.desktopReleased === true && ready.browserVerified === undefined && ready.binding === undefined &&
            ready.backend === undefined
        check(!prompted && ready?.operation === operation && ready.action === review.plan.action &&
          ready.digest === review.hash && ready.writeAuthority === false && targetVerified &&
          verified >= started && verified <= Date.now() && new Date(verified).toISOString() === ready.verifiedAt,
          'invalid-write-preflight')
        prompted = true
        // A concurrent attempt, change of bytes or replacement plan voids consent.
        check(proposal(root, values).hash === review.hash, 'plan-changed')
        if (pinned) {
          automaticAuthorization(root, review.plan, { session, backgroundKey }, pinned.authorization)
          return { operation, approve: review.hash, authorization: pinned.authorization }
        }
        await confirm(summary(review, ready.verifiedAt, session, backgroundKey), review, signal)
        check(proposal(root, values).hash === review.hash, 'plan-changed')
        return { operation, approve: review.hash }
      })
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}
