// Test only the OS boundary with the installed Chrome. No sign-in, remote
// pages, editor commands, debug port, or existing profile are involved.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { executable, protocol } from '../../src/browser-pipe.mjs'
import { privateDir } from '../../src/private-platform.mjs'

export async function smokeChrome() {
  const browser = executable()
  const dir = mkdtempSync(join(tmpdir(), 'cf Chrome test-'))
  const profile = privateDir(join(dir, 'empty profile'), true)
  const child = spawn(browser, [
    '--headless', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--remote-debugging-pipe', 'about:blank'
  ], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const pipe = protocol(child)
  try {
    const { product } = await pipe.send('Browser.getVersion', {}, undefined, 30000)
    assert.match(product, /^(?:Headless)?Chrome\/\d+\./)
    // Startup can respond on the pipe before the initial page exists.
    const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank' })
    assert.ok(targetId)
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true })
    assert.ok(sessionId)
    const { frameTree } = await pipe.send('Page.getFrameTree', {}, sessionId)
    assert.equal(frameTree.frame.url, 'about:blank')
    console.log(product, 'verified a blank page through inherited pipes.')
  } finally {
    try { await pipe.close() } finally {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill()
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 8 })
  }
  assert.equal(child.exitCode, 0)
  console.log('Chrome closed cleanly.')
}
