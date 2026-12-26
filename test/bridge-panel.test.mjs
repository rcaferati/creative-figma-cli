import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { statusPanel } from '../bridge/panel.mjs'
import { authorBundle } from '../bridge/author.mjs'

test('the compact panel is passive, anchored once and shows only known activity', () => {
  const viewport = Object.freeze({ bounds:Object.freeze({ x:50,y:90,width:1000,height:700 }), zoom:2 })
  let options, html, update
  const events = []
  const display = statusPanel({ viewport,
    showUI(body, layout) { html = body; options = layout },
    ui:{ postMessage(value) { events.push(value) } } })
  assert.deepEqual(options, { title:'Bridge', width:160, height:24, themeColors:true, visible:true,
    position:{ x:962, y:98 } })
  assert.doesNotMatch(html, /\b(fetch|postMessage|XMLHttpRequest|WebSocket|innerHTML|eval)\b/)
  const parent = {}, span = {}, body = { dataset:{} }
  runInNewContext(html.match(/<script>([\s\S]*)<\/script>/)[1], { parent,
    document:{ body, querySelector:() => span },
    window:{ addEventListener(type, fn) { assert.equal(type, 'message'); update = fn } } })
  for (const state of ['Reading', 'Reading', 'Verifying', 'Reconnecting', 'Idle']) display(state)
  assert.deepEqual(events, ['Reading','Verifying','Reconnecting','Idle'])
  for (const pluginMessage of events) {
    update({ source:parent, data:{pluginMessage} })
    assert.equal(span.textContent, pluginMessage === 'Idle' ? 'Connected · Idle' : pluginMessage)
  }
  update({source:{}, data:{pluginMessage:'Editing'}})
  update({source:parent, data:{pluginMessage:'secret'}})
  assert.equal(span.textContent, 'Connected · Idle')
  assert.equal(body.dataset.state, 'idle')
})

test('missing UI, an unavailable iframe or a failed notification never stops a task', () => {
  for (const stub of [{}, {showUI(){ throw Error() }}, {showUI(){}, ui:{postMessage(){ throw Error() }}}]) {
    const display = statusPanel({viewport:{}, ...stub})
    assert.doesNotThrow(() => { display('Editing'); display('Idle') })
  }
  assert.doesNotMatch(authorBundle({}, true), /showUI|<script>|ui\.postMessage/)
  assert.match(authorBundle({resident:true}), /showUI/)
})
