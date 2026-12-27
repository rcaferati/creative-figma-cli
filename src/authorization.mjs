import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { browserHome, checkBinding, validKey } from './browser-home.mjs'
import { check } from './commands.mjs'
import { digest, privateDir, uuid } from './local.mjs'
import { readPrivate, writePrivate } from './private-platform.mjs'

export const defaultMode = 'autonomous'
const name = 'authorization.json'
const lock = 'authorization.lock'
const invalid = 'invalid-authorization'
const exists = path => !!lstatSync(path, { throwIfNoEntry: false })
const page = id => typeof id === 'string' && /^\d+:\d+$/.test(id) && id.length <= 128
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const exact = (value, keys) => Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))

// Bind explicit choices to one private installation. A copied settings file
// cannot grant access in another home. The browser also has a workspace UUID.
function workspace(root) {
  const base = privateDir(root)
  const browser = browserHome(base)
  const identity = digest(JSON.stringify([base, browser?.workspace ?? 'desktop']))
  return { base, browser, identity }
}

function validate(record, identity) {
  check(record?.version === 1 && record.workspace === identity && uuid(record.generation), invalid)
  const keys = ['version', 'workspace', 'generation', 'mode']
  if (record.mode === 'scoped') {
    const { scope, since, until } = record
    check(Number.isSafeInteger(since) && since > 0 && Number.isSafeInteger(until) &&
      until > since && until - since <= 86400000 && until <= 8640000000000000, invalid)
    check(scope && (scope.sessionHash
      ? exact(scope, ['sessionHash']) && hash(scope.sessionHash)
      : hash(scope.fileHash) && (exact(scope, ['fileHash']) ||
        (exact(scope, ['fileHash', 'pageId']) && page(scope.pageId)))), invalid)
    keys.push('scope', 'since', 'until')
  } else check(['manual', 'autonomous'].includes(record.mode), invalid)
  check(exact(record, keys), invalid)
}

function policy({ base, identity }, committing = false) {
  check(committing || !exists(join(base, lock)), 'authorization-busy')
  const path = join(base, name)
  if (!exists(path)) return { mode: defaultMode, workspace: identity }
  const bytes = readPrivate(path, invalid, 2048)
  let record
  try { record = JSON.parse(bytes) } catch { throw Error(invalid) }
  validate(record, identity)
  return record
}

function status(record) {
  const { mode, scope, since, until } = record
  const now = Date.now()
  return { mode, source: record.generation ? 'configured' : 'default', verification: 'automatic',
    ...(scope && { scope: scope.sessionHash ? 'session' : scope.pageId ? 'page' : 'document',
      ...(scope.pageId && { pageId: scope.pageId }), expiresAt: new Date(until).toISOString(),
      expired: now < since || now >= until }) }
}

export function authorizationStatus(root) {
  if (!exists(root)) return status({ mode: defaultMode })
  return status(policy(workspace(root)))
}

function allowedPage(plan, id) {
  if (!id) return true
  if (plan.action === 'explore') return plan.appendTo === id
  if (plan.action === 'revise') return plan.pageId === id
  return plan.action === 'promote' && plan.destination?.create === false && plan.destination.id === id
}

// A prepared proposal remains useful even when automation is unavailable.
// Never discard its ID or suggest an automatic command we know will fail.
export function proposalAuthorization(root, { plan, session }) {
  try {
    const current = workspace(root)
    const record = policy(current)
    const info = status(record)
    const { scope } = record
    if (!scope) return info
    if (info.expired) return { ...info, blocked: 'authorization-expired' }
    const allowed = scope.sessionHash
      ? plan.action !== 'explore' && (!session || digest(session) === scope.sessionHash)
      : allowedPage(plan, scope.pageId) && (plan.binding
        ? digest(plan.binding.fileKey) === scope.fileHash : !session)
    return allowed ? info : { ...info, blocked: 'outside-authorization-scope' }
  } catch (error) {
    return { blocked: error.message === 'authorization-busy' ? error.message : invalid }
  }
}

// Serialize only the final compare-and-replace, never the operator prompt.
// A crash while holding the lock blocks automated writes until recovery.
function commit(current, record, previous) {
  const { base } = current
  const temp = join(base, name + '.' + record.generation)
  const path = join(base, lock)
  writePrivate(temp, JSON.stringify(record), true)
  try {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) {
      if (error.code === 'EEXIST') throw Error('authorization-busy')
      throw error
    }
    try {
      const fresh = workspace(base)
      check(fresh.identity === current.identity, 'authorization-changed')
      if (previous) {
        check(JSON.stringify(policy(fresh, true)) === JSON.stringify(previous), 'authorization-changed')
        checkBinding(fresh.browser?.binding, current.browser?.binding)
        if (record.until) check(Date.now() < record.until, 'authorization-expired')
      }
      renameSync(temp, join(base, name))
    } finally { rmdirSync(path) }
  } finally { rmSync(temp, { force: true }) }
}

// The CLI supplies an operator-only terminal prompt for enabling automation.
// Reducing authority is always allowed, including recovery from bad settings.
export async function authCommand(root, args, confirm) {
  const [command, ...options] = args
  if (command === 'status' && !options.length) return authorizationStatus(root)
  const mode = command === 'revoke' ? 'manual' : command
  check(['manual', 'autonomous', 'scoped'].includes(mode) &&
    (mode === 'scoped' || !options.length), 'unexpected-options')
  const { values, tokens } = parseArgs({ args: options, tokens: true, allowPositionals: false,
    options: { 'file-key': { type: 'string' }, 'page-id': { type: 'string' },
      session: { type: 'string' }, minutes: { type: 'string' } } })
  check(tokens.length === Object.keys(values).length && tokens.every(t => t.kind === 'option'), 'unexpected-options')
  const { 'file-key': key, 'page-id': pageId, session, minutes = '60' } = values
  check(exists(root), 'init-required')
  const current = workspace(root)
  const { base, browser, identity } = current
  if (!browser) {
    check(exists(join(base, 'bridge')), 'init-required')
    privateDir(join(base, 'bridge'))
  }
  const record = { version: 1, workspace: identity, generation: randomUUID(), mode }
  if (mode === 'scoped') {
    check(/^[1-9]\d{0,3}$/.test(minutes) && Number(minutes) <= 1440, 'invalid-authorization-duration')
    if (session !== undefined) {
      check(uuid(session) && key === undefined && pageId === undefined, 'invalid-authorization-scope')
      record.scope = { sessionHash: digest(session) }
    } else {
      check(validKey(key) && (pageId === undefined || page(pageId)), 'invalid-authorization-scope')
      if (browser) check(key === browser.binding?.fileKey, 'backend-target-mismatch')
      record.scope = { fileHash: digest(key), ...(pageId && { pageId }) }
    }
    record.since = Date.now()
    record.until = record.since + Number(minutes) * 60000
  }
  validate(record, identity)
  const previous = mode !== 'manual' && policy(current)
  if (previous) {
    const boundary = session ? 'author session ' + session : key
      ? 'file ' + key + (pageId ? ', existing page ' + pageId : '') : 'any paired file in this CLI home'
    await confirm('Enable ' + mode + ' writes in ' + (browser ? 'Chrome' : 'Desktop') + ' for ' + boundary +
      (record.until ? ' until ' + new Date(record.until).toISOString() : ' until revoked') +
      '.\nTrusted recipes run with document access. Writes will be verified automatically.', digest(JSON.stringify(record)))
  }
  commit(current, record, previous)
  return authorizationStatus(root)
}

// The policy fingerprint pins a decision to the exact configuration read
// before preflight. It carries no permission by itself. Every receiving
// process evaluates the actual plan and transport again before issuance.
export function automaticAuthorization(root, plan, { session, backgroundKey } = {}, expected) {
  const current = workspace(root)
  const record = policy(current)
  const { mode, scope, since, until } = record
  const authorization = digest(JSON.stringify(record))
  if (expected !== undefined) check(expected === authorization, 'authorization-changed')
  check(mode !== 'manual', 'manual-approval-required')
  checkBinding(plan.binding, current.browser?.binding)
  if (current.browser) check(plan.binding && !backgroundKey, 'backend-target-mismatch')
  if (mode === 'scoped') {
    const now = Date.now()
    check(now >= since && now < until, 'authorization-expired')
    if (scope.sessionHash) {
      check(uuid(session) && digest(session) === scope.sessionHash && plan.action !== 'explore',
        'outside-authorization-scope')
    } else {
      const key = plan.binding?.fileKey ?? backgroundKey
      check(validKey(key) && digest(key) === scope.fileHash, 'outside-authorization-scope')
      check(allowedPage(plan, scope.pageId), 'outside-authorization-scope')
    }
  }
  return { mode, authorization, until }
}
