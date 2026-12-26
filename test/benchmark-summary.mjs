import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'

// Independent of the launcher and observer. Never put a path, a node or
// session identifier, a digest, or any design content in the public result.
const scopes = ['index', 'text', 'layers', 'render']
const positive = n => Number.isFinite(n) && n > 0
const identifier = id => typeof id === 'string' && id.trim().length > 0

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function median(values) {
  values.sort((a, b) => a - b)
  const i = Math.floor(values.length / 2)
  return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2
}

function timings(trials, pairingsPerTrial) {
  function measure(steps) {
    const pair = steps.reduce((sum, s) => sum + s.pairMs, 0)
    const read = steps.reduce((sum, s) => sum + s.readMs, 0)
    return { total: pair + read, pair, read }
  }
  function medians(groups) {
    const samples = groups.map(measure)
    return Object.fromEntries(['total', 'pair', 'read'].map(k => [k, median(samples.map(s => s[k]))]))
  }
  const totals = medians(trials)
  const followUps = medians(trials.map(steps => steps.slice(1)))
  return {
    trials: trials.length,
    pairingsPerTrial,
    // Each total is timed as one workload before taking the median.
    medianMs: { ...totals, followUps: followUps.total, followUpRead: followUps.read },
    byScopeMs: Object.fromEntries(scopes.map((kind, i) => [kind, medians(trials.map(s => [s[i]]))]))
  }
}

export function summarize(trials) {
  check(Array.isArray(trials), 'Expected an array of trials')
  const groups = { fresh: [], reused: [] }
  const ids = new Set()
  const sessions = new Set()
  const counts = {}
  const baseline = {}
  let target
  for (const trial of trials) {
    const { mode, steps } = trial ?? {}
    check(mode === 'fresh' || mode === 'reused', 'Invalid benchmark mode')
    check(Array.isArray(steps) && steps.length === scopes.length, 'Incomplete workload')
    groups[mode].push(steps)
    for (const [i, step] of steps.entries()) {
      const { kind, pairMs, readMs, receipt: r } = step ?? {}
      check(kind === scopes[i] && r?.request?.kind === kind, 'Mismatched read order or scope')
      if (kind !== 'index') {
        target ??= r.request.target
        check(typeof target === 'string' && /^I?\d+:\d+(;\d+:\d+)*$/.test(target), 'Invalid benchmark target')
      }
      check(equal(r.request, kind === 'index' ? { kind } : { kind, target }), 'Mismatched read request')
      const followUp = mode === 'reused' && i > 0
      check(positive(readMs) && (followUp ? pairMs === 0 : positive(pairMs)), 'Invalid command timing')
      check(r.binding === 'paired-instance' && r.documentWrites === 0, 'Expected paired, read-only evidence')
      check(identifier(r.id) && !ids.has(r.id), 'Missing or repeated receipt')
      ids.add(r.id)
      check(identifier(r.session) && (followUp
        ? r.session === steps[0].receipt.session
        : !sessions.has(r.session)), 'Unexpected session identity')
      sessions.add(r.session)
      check(r.read === (followUp ? i + 1 : 1) && r.reused === followUp, 'Unexpected reader sequence')
      const closed = mode === 'fresh' || i === scopes.length - 1
      check(r.reader === (closed ? 'closed' : 'reusable'), 'Unexpected reader lifetime')
      check(Number.isSafeInteger(r.count) && r.count > 0 && r.count <= 10000, 'Invalid or empty observation')
      const names = kind === 'render' ? ['data.json', 'render.png'] : ['data.json']
      check(equal(Object.keys(r.files ?? {}).sort(), names), 'Missing or unexpected evidence')
      const fingerprint = names.map(name => {
        const file = r.files[name]
        check(typeof file?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256) &&
          Number.isSafeInteger(file.bytes) && file.bytes > 0, 'Invalid evidence descriptor')
        return [file.sha256, file.bytes]
      })
      counts[kind] ??= r.count
      baseline[kind] ??= fingerprint
      check(counts[kind] === r.count && equal(baseline[kind], fingerprint), 'Evidence changed across trials')
    }
  }
  check(groups.fresh.length && groups.reused.length, 'Both benchmark modes are required')
  check(counts.layers === counts.render && counts.text <= counts.layers, 'Inconsistent layer counts')
  const fresh = timings(groups.fresh, 4)
  const reused = timings(groups.reused, 1)
  const ratio = key => fresh.medianMs[key] / reused.medianMs[key]
  return {
    fresh, reused,
    speedup: {
      includingPairing: ratio('total'), excludingPairing: ratio('read'),
      followUps: ratio('followUps'), followUpRead: ratio('followUpRead')
    },
    verified: { reads: ids.size, sessions: sessions.size, counts, documentWrites: 0, matchingContent: true }
  }
}

// Run locally while the private receipt directories are still available.
// Rehash each artifact and cross-check the scopes against one another.
export function verifyArtifacts(trials) {
  const summary = summarize(trials)
  for (const { steps } of trials) {
    const data = {}
    for (const { kind, receipt } of steps) {
      const { directory, data: inline, count, ...record } = receipt
      check(typeof directory === 'string' && isAbsolute(directory) && basename(directory) === record.id,
        'Invalid receipt directory')
      function bytes(name) {
        try { return readFileSync(join(directory, name)) } catch { throw new Error('Missing local evidence') }
      }
      function json(buffer) {
        try { return JSON.parse(buffer) } catch { throw new Error('Malformed local evidence') }
      }
      check(equal(json(bytes('receipt.json')), record), 'Local receipt differs from CLI output')
      for (const [name, file] of Object.entries(record.files)) {
        const buffer = bytes(name)
        check(buffer.length === file.bytes && createHash('sha256').update(buffer).digest('hex') === file.sha256,
          'Local evidence digest mismatch')
        if (name === 'data.json') data[kind] = json(buffer)
        else check(buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', 'Invalid render signature')
      }
      const result = data[kind]
      const items = kind === 'index' ? result?.children : kind === 'text' ? result?.texts : result?.layers
      check(result?.kind === kind && result.target === record.request.target && Array.isArray(items) &&
        items.length === count && (inline === undefined || equal(inline, result)), 'Local observation differs')
    }
    check(data.layers.layers[0]?.id === data.layers.target && equal(data.layers.layers, data.render.layers),
      'Render and layer observations disagree')
    const texts = data.layers.layers.filter(n => n?.type === 'TEXT').map(({ id, characters }) => ({ id, characters }))
    check(equal(data.text.texts, texts), 'Text and layer observations disagree')
  }
  return { ...summary, verified: { ...summary.verified, artifactReadback: true } }
}
