import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from '../examples/last-light/fixture.mjs'
import { observe } from '../bridge/observe.mjs'
import { verify } from '../src/verify.mjs'
import { record } from '../src/local.mjs'
import { present } from '../src/main.mjs'
import { summarize, verifyArtifacts } from './benchmark-summary.mjs'

function trial(mode, read = 10) {
  const session = randomUUID()
  const steps = ['index', 'text', 'layers', 'render'].map((kind, i) => {
    const reused = mode === 'reused' && i > 0
    const files = { 'data.json': { sha256: 'a'.repeat(64), bytes: 32 } }
    if (kind === 'render') files['render.png'] = { sha256: 'b'.repeat(64), bytes: 128 }
    const receipt = {
      request: kind === 'index' ? { kind } : { kind, target: '1:2' },
      id: randomUUID(), session: mode === 'fresh' ? randomUUID() : session,
      read: reused ? i + 1 : 1, reused, reader: mode === 'fresh' || i === 3 ? 'closed' : 'reusable',
      documentWrites: 0, binding: 'paired-instance', files, count: i < 2 ? 1 : 3
    }
    return { kind, pairMs: reused ? 0 : 100, readMs: read, receipt }
  })
  return { mode, steps }
}

test('compares complete workloads and separates the cost of pairing from read time', () => {
  const trials = [trial('reused', 6), trial('fresh', 8), trial('fresh', 12), trial('reused', 4)]
  const original = structuredClone(trials)
  const result = summarize(trials)
  assert.deepEqual(trials, original)
  assert.deepEqual(result.fresh.medianMs, { total: 440, pair: 400, read: 40, followUps: 330, followUpRead: 30 })
  assert.deepEqual(result.reused.medianMs, { total: 120, pair: 100, read: 20, followUps: 15, followUpRead: 15 })
  assert.deepEqual(result.reused.byScopeMs.text, { total: 5, pair: 0, read: 5 })
  assert.deepEqual(result.speedup, {
    includingPairing: 440 / 120, excludingPairing: 2, followUps: 22, followUpRead: 2
  })
  assert.equal(result.verified.sessions, 10)
  assert.equal(result.verified.reads, 16)
})

test('median workload uses observed trials even when different steps are slow each time', () => {
  const runs = [trial('fresh'), trial('fresh'), trial('fresh')]
  runs.forEach(({ steps }, i) => { steps[i].readMs += 110 })
  const summary = summarize([...runs, trial('reused')])
  assert.equal(summary.fresh.medianMs.read, 150)
  assert.equal(summary.fresh.medianMs.total, 550)
  assert.equal(summary.fresh.byScopeMs.index.read, 10)
})

test('refuses incomplete, unmatched or unverified comparisons', () => {
  assert.throws(() => summarize([trial('fresh')]), /Both benchmark modes/)
  const changes = [
    steps => steps.pop(),
    steps => steps.reverse(),
    steps => { steps[1].receipt.request.target = '1:4' },
    steps => { steps[1].receipt.request.script = 'extra' },
    steps => { steps[1].receipt.binding = 'pending' },
    steps => { steps[1].receipt.id = steps[0].receipt.id },
    steps => { steps[1].receipt.session = 'unrelated' },
    steps => { steps[1].receipt.read = 1 },
    steps => { steps[1].receipt.reused = false },
    steps => { steps[1].receipt.documentWrites = 1 },
    steps => { steps[1].receipt.count = 0 },
    steps => { steps[1].pairMs = 5 },
    steps => { steps[0].pairMs = 0 },
    steps => { steps[0].readMs = NaN },
    steps => { steps[3].receipt.reader = 'reusable' },
    steps => { delete steps[3].receipt.files['render.png'] },
    steps => { steps[3].receipt.files['render.png'].sha256 = 'c'.repeat(64) },
    steps => { steps[2].receipt.files['data.json'].sha256 = 'c'.repeat(64) }
  ]
  for (const change of changes) {
    const reused = trial('reused')
    change(reused.steps)
    assert.throws(() => summarize([trial('fresh'), reused]), undefined, String(change))
  }
  const fresh = trial('fresh')
  fresh.steps[1].receipt.session = fresh.steps[0].receipt.session
  assert.throws(() => summarize([fresh, trial('reused')]), /session identity/)
})

test('independent local readback protects content and reports no raw IDs, design data, paths or digests', async t => {
  const base = mkdtempSync(join(tmpdir(), 'cf-summary-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const trials = [trial('fresh'), trial('reused')]
  const figma = fixture()
  for (const { steps } of trials) {
    for (const step of steps) {
      const { files, count, ...evidence } = step.receipt
      const result = await observe(figma, evidence.request)
      step.receipt = present(record({ base }, evidence, verify(evidence.request, result)))
    }
  }
  const result = verifyArtifacts(trials)
  assert.equal(result.verified.artifactReadback, true)
  const { receipt } = trials[1].steps[3]
  for (const value of [base, receipt.id, receipt.session, receipt.request.target,
    receipt.files['render.png'].sha256, 'Last Light']) {
    assert.ok(!JSON.stringify(result).includes(value))
  }
  writeFileSync(join(receipt.directory, 'render.png'), 'invalid image')
  assert.throws(() => verifyArtifacts(trials), /digest mismatch/)
})
