// Integration test with real local rendering and no Figma connection.
// An optional absolute candidate path exercises the installed copy.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { createRequire } from 'node:module'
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
  if (process.platform === 'darwin') {
    env.CAPE_RENDER_IDLE_MS = String(3000 + process.pid % 1000)
    const saved = {...env}
    env.CAPE_RENDER_SHELL = process.execPath
    const refusal = run(['preview', ...recipe], 'preview-engine-required')
    assert.match(refusal.next,/private CAPE Render Engine/)
    delete env.CAPE_RENDER_SHELL
    Object.assign(env,saved)
  }
  const preview = run(['preview', ...recipe])
  const reused = report => {
    if (process.platform !== 'darwin') return
    assert.equal(preview.session.shared,true)
    assert.equal(report.session.shared,true)
    assert.equal(report.session.reused,true)
    assert.equal(report.session.workerPid,preview.session.workerPid)
    assert.equal(report.session.browserPid,preview.session.browserPid)
  }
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
      reused(variant)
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
  const automatic = () => run(['explore', '--title', 'Fixture', '--page', 'New', ...recipe], 'browser-owner-stopped')
  if (process.platform === 'darwin') {
    const warm = automatic().preview
    reused(warm)
    assert.equal(warm.documentWrites,0)
    assert.equal(warm.writeAuthority,false)
    // A warm GPU can round a handful of transformed glyph edges differently.
    // Validate each print against its own files. Never substitute one for the other.
    assert.equal(run(['check-print',...recipe,'--print',warm.print.path]).printHash,warm.print.sha256)
    const drawing = ({frames,comparison,...rest})=>rest
    assert.deepEqual(drawing(json(warm.print.path)),drawing(json(preview.print.path)))
    const {PNG} = createRequire(join(pkg,'node_modules/cape-render/package.json'))('pngjs')
    for (const name of ['frame-01.png','comparison.png']) {
      const decode = p=>PNG.sync.read(readFileSync(join(p.directory,name)))
      const a=decode(preview), b=decode(warm)
      assert.deepEqual([a.width,a.height],[b.width,b.height])
      let pixels=0, maximum=0
      for (let i=0;i<a.data.length;i+=4) {
        if (a.data.readUInt32BE(i)===b.data.readUInt32BE(i)) continue
        const y=Math.floor(i/4/a.width)
        assert.ok(name==='frame-01.png' ? y<200 : y>=60 && y<240, 'changed outside masthead')
        assert.equal(a.data[i+3],b.data[i+3])
        pixels++
        for (let c=0;c<3;c++) maximum=Math.max(maximum,Math.abs(a.data[i+c]-b.data[i+c]))
      }
      t.diagnostic('Warm '+name+' differs at '+pixels+' pixels, maximum RGB delta '+maximum)
      assert.ok(pixels<=32 && maximum<=1)
    }
    // Preserve the original exact cold-to-cold print gate, including both PNGs.
    await pause(warm.session.idleMs+1100)
    assert.throws(()=>process.kill(warm.session.workerPid,0),{code:'ESRCH'})
  }
  const failed = automatic()
  if (process.platform==='darwin') assert.equal(failed.preview.session.reused,false)
  assert.equal(failed.preview.print.sha256, preview.print.sha256)
  assert.notEqual(failed.preview.directory, preview.directory)
  assert.ok(existsSync(failed.preview.imagePath))
  assert.equal(failed.preview.documentWrites, 0)
  assert.equal(failed.preview.writeAuthority, false)
  writeFileSync(preview.imagePath, 'changed')
  run(args, 'print-evidence-changed')
})
