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

for (const scenario of ['slow', 'timeout', 'changed source', 'changed destination', 'lost load']) {
  test('new promotion page uses one start permit during ' + scenario, async t => {
    let now = 0, clones = 0
    t.mock.method(Date, 'now', () => now)
    const owner = { id:'1:1', name:'Drafts', getPluginData:()=>'parent' }
    const source = { id:'1:2', parent:owner, type:'FRAME', getPluginData:()=>'', clone() {
      clones++
      return { id:'2:2', type:'FRAME', parent:owner, setPluginData() {} }
    } }
    owner.children = [source]
    const root = { children:[owner] }
    const editor = { root, currentPage:owner, createPage() {
      const page = { id:'2:1', children:[], setPluginData(k,v) { this[k]=v }, getPluginData(k) { return this[k] },
        appendChild(node) { this.children.push(node); node.parent=this },
        async loadAsync() {
          assert.equal(this['creative-figma-promotion'],'op')
          now += scenario === 'timeout' ? 180000 : 10001
          if (scenario === 'changed source') source.locked = true
          if (scenario === 'changed destination') this.children.push({ id:'4:1' })
          if (scenario === 'lost load') throw Error('lost')
        } }
      root.children.push(page)
      return page
    } }
    const job = { page:owner.name, request:{ pageId:owner.id }, operation:'op', parentOperation:'parent',
      destination:{ create:true, name:'Approved' }, picks:[{ source:source.id, x:0, y:0 }] }
    const snapshot = async () => ({ index:{ pages:root.children.map(({id,name})=>({id,name})) },
      rounds:root.children.slice(1).map(p=>({ pageId:p.id, operation:'op', promotion:true })) })
    const sent = []
    const post = async route => {
      sent.push(route)
      return { operation:'op', deadline:10000, finishBy:180000, refusal:'unused' }
    }
    const capture = async (...args) => {
      args.at(-1)(()=>{},'source')
      return { source:{ additional:[], roots:[source.id] }, destination:null }
    }
    const run = promote(editor,job,snapshot,post,()=>{},()=>{},capture)
    if (scenario === 'slow') assert.equal((await run).copies.length,1)
    else await assert.rejects(run, { timeout:/bridge-timeout/, 'changed source':/unsafe-target/,
      'changed destination':/destination-changed/, 'lost load':/lost/ }[scenario])
    assert.deepEqual(sent,['authorize'])
    assert.equal(root.children.length,2)
    assert.equal(clones,scenario === 'slow' ? 1 : 0)
  })
}
