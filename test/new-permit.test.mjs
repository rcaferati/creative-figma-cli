import assert from 'node:assert/strict'
import test from 'node:test'
import { promote } from '../bridge/promote.mjs'

for (const drift of ['none', 'camera', 'source', 'destination', 'rounds', 'component', 'deadline', 'late-failure']) {
  test('promotion with a 12.534s export and ' + drift + ' at commit', async t => {
    let now = 0, issued = false, refused = 0, clones = 0
    t.mock.method(Date, 'now', () => now)
    const owner = { id: '1:1', name: 'Original', getPluginData: () => 'parent' }
    const page = { id: '2:1', children: [], name: 'Destination', appendChild(copy) { copy.parent = this } }
    const figma = { root: { children: [owner, page] }, currentPage: owner }
    const source = { id: '1:2', parent: owner, type: 'FRAME', getPluginData: () => '',
      clone() {
        ++clones
        if (drift === 'late-failure') throw Error('after-first-write')
        return { id: '2:2', parent: owner, type: 'FRAME', setPluginData() {} }
      } }
    owner.children = [source]
    const job = { parentOperation:'parent', page: owner.name, request:{pageId:owner.id},
      destination:{id:page.id}, picks:[{ source:source.id, x:0, y:0 }], operation:'promotion' }
    function guard(kind) {
      return () => { if (issued && drift === kind) throw Error('drift') }
    }
    const snapshot = async pin => { assert(!issued); pin(guard('rounds')); return {} }
    const capture = async (...args) => {
      assert(!issued)
      now += 12534
      const pinned = guard('source')
      pinned.components = async () => guard('component')()
      args.at(-1)(pinned, 'source')
      args.at(-1)(guard('destination'))
      return { destination: {} }
    }
    const post = async (path, data) => {
      if (path === 'refuse') {
        assert.deepEqual(data, {operation:job.operation,refusal:'unused'})
        refused++
        return
      }
      assert.equal(path, 'authorize')
      assert.equal(now, 12534)
      assert(!issued)
      issued = true
      const deadline = now + 10000
      if (drift === 'deadline') now = deadline
      return { operation:job.operation, deadline, refusal:'unused' }
    }
    const task = promote(figma, job, snapshot, post, guard('camera'), () => {}, capture)
    if (drift === 'none') assert.equal((await task).copies.length, 1)
    else await assert.rejects(task, drift === 'deadline' ? /permit-expired/ :
      drift === 'late-failure' ? /after-first-write/ : /drift/)
    const entered = ['none','late-failure'].includes(drift)
    assert.equal(clones, entered ? 1 : 0)
    assert.equal(refused, entered ? 0 : 1)
  })
}
