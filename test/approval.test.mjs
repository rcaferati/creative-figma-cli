import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { inspect } from '../examples/approve.mjs'

const hash = data => createHash('sha256').update(data).digest('hex')
test('a trusted terminal must approve one intact plan and the exact recipe', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-approve-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cli = join(dir, 'cli')
  const path = join(dir, 'plan.json')
  const recipe = join(dir, 'recipe.mjs')
  writeFileSync(recipe, 'example')
  const plan = { version: 1, operation: randomUUID(), expiresAt: new Date(Date.now() + 60000).toISOString() }
  function save() { writeFileSync(path, JSON.stringify({ plan, digest: hash(JSON.stringify(plan)) })) }
  for (const action of ['revise', 'promote']) {
    plan.action = action
    save()
    assert.deepEqual(inspect([cli, path]).flags, ['approve', '--operation', plan.operation])
    assert.throws(() => inspect([cli, path, recipe]))
    const attempt = spawnSync(process.execPath,
      [fileURLToPath(new URL('../examples/approve.mjs', import.meta.url)), cli, path],
      { input: hash(JSON.stringify(plan)) + '\n', encoding: 'utf8' })
    assert.equal(attempt.status, 1)
    assert.match(attempt.stderr, /interactive terminal/)
  }
  plan.action = 'explore'
  plan.recipeHash = hash('example')
  save()
  assert.throws(() => inspect([cli, path]))
  assert.deepEqual(inspect([cli, path, recipe]).flags, ['approve', '--operation', plan.operation, '--recipe', recipe])
  writeFileSync(recipe, 'changed')
  assert.throws(() => inspect([cli, path, recipe]))
  plan.action = 'promote'
  writeFileSync(path, JSON.stringify({ plan, digest: 'stale' }))
  assert.throws(() => inspect([cli, path]))
  plan.expiresAt = '2000-01-01T00:00:00Z'
  save()
  assert.throws(() => inspect([cli, path]))
  plan.action = 'read'
  plan.expiresAt = new Date(Date.now() + 60000).toISOString()
  save()
  assert.throws(() => inspect([cli, path]))
})
