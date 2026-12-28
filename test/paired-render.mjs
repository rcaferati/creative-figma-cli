// Integration test with real local rendering and no Figma connection.
// An optional absolute candidate path exercises the installed copy.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

test('one install renders, checks a print and previews a new page even with no editor', async t => {
  const pkg = process.env.CF_TEST_PACKAGE || fileURLToPath(new URL('..', import.meta.url))
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json')))
  const root = mkdtempSync(join(tmpdir(), 'paired render-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(root, 'home')
  const env = { ...process.env, CREATIVE_FIGMA_HOME: home, CREATIVE_FIGMA_CHROME: join(root, 'absent') }
  const run = (args, failure) => {
    const result = spawnSync(process.execPath, [resolve(pkg, manifest.bin['creative-figma']), ...args], {
      cwd: root, encoding: 'utf8', env, timeout: 95000, windowsHide: true
    })
    assert.ifError(result.error)
    if (!failure) {
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    }
    assert.ok(result.status > 0)
    const error = JSON.parse(result.stderr)
    assert.equal(error.error, failure)
    return error
  }
  const recipe = ['--recipe', 'night-bloom']
  const preview = run(['preview', ...recipe])
  assert.equal(preview.renderer, 'cape-render')
  assert.equal(preview.rendererVersion, manifest.dependencies['cape-render'])
  assert.equal(preview.frames, 1)
  assert.equal(preview.print.language, 'svg')
  assert.equal(preview.warnings, 0)
  assert.equal(preview.documentWrites, 0)
  assert.equal(preview.writeAuthority, false)
  assert.equal(readFileSync(preview.imagePath).toString('hex', 0, 8), '89504e470d0a1a0a')
  const args = ['check-print', ...recipe, '--print', preview.print.path]
  const checked = run(args)
  assert.equal(checked.printHash, preview.print.sha256)
  assert.equal(checked.fidelity.layers, 77)
  assert.equal(checked.fidelity.nativeVerified, false)

  const json = file => JSON.parse(readFileSync(file, 'utf8'))
  const layout = json(join(preview.directory, preview.layout))
  assert.ok(layout.fonts.length > 0 && layout.fonts.every(font => !font.fallback))
  for (const ink of ['#B742D8', '#14B8BA']) {
    await t.test(`Night Bloom ${ink} changes only the five petal fills`, () => {
      const variant = run(['preview', ...recipe, '--options', JSON.stringify({ ink }), '--agent'])
      assert.notEqual(variant.directory, preview.directory)
      assert.equal(variant.documentWrites, 0)
      assert.equal(variant.writeAuthority, false)
      assert.equal(variant.content[0].type, 'image')
      assert.deepEqual(Buffer.from(variant.content[0].data, 'base64'), readFileSync(variant.imagePath))
      assert.notEqual(variant.image.sha256, json(preview.print.path).frames[0])
      assert.deepEqual(json(join(variant.directory, variant.layout)), layout)

      const expected = json(preview.print.path).elements
      const petals = expected.filter(([tag, , attrs]) => tag === 'path' && attrs.name === 'Scarlet')
      assert.equal(petals.length, 5)
      for (const [, , attrs] of petals) {
        assert.equal(attrs.fill, '#FF462E')
        attrs.fill = ink
      }
      assert.deepEqual(json(variant.print.path).elements, expected)
      const handoff = run(['check-print', ...recipe, '--print', variant.print.path])
      assert.equal(handoff.fidelity.layers, 77)
      assert.equal(handoff.fidelity.nativeVerified, false)
      assert.equal(handoff.documentWrites, 0)
    })
  }
  assert.equal(existsSync(home), false)
  // No live target, owner, credentials or write grant. The preview must survive.
  mkdirSync(home, { mode: 0o700 })
  writeFileSync(join(home, 'browser.json'), JSON.stringify({ backend: 'browser', workspace: randomUUID() }), { mode: 0o600 })
  const failed = run(['explore', '--title', 'Fixture', '--page', 'New', ...recipe], 'browser-owner-stopped')
  assert.equal(failed.preview.print.sha256, preview.print.sha256)
  assert.notEqual(failed.preview.directory, preview.directory)
  assert.ok(existsSync(failed.preview.imagePath))
  assert.equal(failed.preview.documentWrites, 0)
  assert.equal(failed.preview.writeAuthority, false)
  writeFileSync(preview.imagePath, 'changed')
  run(args, 'print-evidence-changed')
})
