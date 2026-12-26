import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { join } from 'node:path'
import { fixture } from '../../examples/last-light/fixture.mjs'

export function simulate(root, options = {}) {
  const state = { launches: 0, checks: 0, endpoints: [], closed: 0, plugins: [], document: fixture() }
  state.health = async target => ({ ready: !!target, inactive: true, registered: true })
  state.launch = async ({ command, onReady, signal }) => {
    state.launches++
    await onReady({ documentKey: options.desktopKey ?? 'unavailable' })
    if (options.beforeDispatch) await options.beforeDispatch(state)
    const script = readFileSync(join(root, 'bridge', 'code.js'), 'utf8')
    const figma = state.document
    figma.command = command === 'Pair' ? 'pair' : 'read'
    figma.notify = message => {
      state.code = message.match(/\d{8}$/)[0]
      return { cancel() { state.dismissed = true } }
    }
    figma.closePlugin = () => { state.closed++ }
    const end = Promise.withResolvers()
    signal.addEventListener('abort', () => end.reject(new Error('aborted')), { once: true })
    state.takeover = () => end.reject(new Error('desktop-context-lost'))
    if (!options.noPlugin) {
      state.plugins.push(runInNewContext(script, {
        figma, setTimeout,
        async fetch(url, opts) {
          state.endpoints.push(new URL(url).pathname)
          await options.fetch?.(url, opts, state)
          return fetch(url.replace('localhost', '127.0.0.1'), opts)
        }
      }))
    }
    return {
      closed: end.promise, close() { end.resolve() },
      async checkContext() { state.checks++; await options.check?.(state) }
    }
  }
  return state
}

export function launch(options) {
  return simulate(process.env.CREATIVE_FIGMA_HOME).launch(options)
}
