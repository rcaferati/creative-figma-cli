import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { deadline } from '../src/availability.mjs'
import { currentRoute, digest, initialize, paths } from '../src/local.mjs'
import { run } from '../src/main.mjs'
import { host } from '../src/pool-host.mjs'
import { documentListener, locked, lookup, routeCommand } from '../src/pool.mjs'
import { yieldReader } from '../src/routing.mjs'
import { start } from '../src/session.mjs'
import { openSocket, reuse } from '../src/socket.mjs'
import { simulate } from './support/driver.mjs'
import { temporaryHome } from './support/home.mjs'

const key = 'A'.repeat(22)
const hash = digest(key)

async function fixture(t) {
  const {root, cleanup} = temporaryHome('cf-scheduling-')
  initialize(root)
  const pool = await host(root,{number:0,idle:30000})
  t.after(async () => { await pool.stop(); cleanup() })
  const {generation} = await lookup(root)
  return {root, enter:fn => locked(root,hash,generation,fn)}
}

test('a waiting keyed read lets the attached author end its session before dispatch', {
  skip:process.platform !== 'darwin', timeout:10000
}, async t => {
  const {root,enter} = await fixture(t)
  for (const name of ['HOME','CREATIVE_FIGMA_HOME']) {
    const previous = process.env[name]
    process.env[name] = root
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  }
  const resident = randomUUID(), session = randomUUID()
  const inspected = Promise.withResolvers()
  let attached = true, dispatches = 0
  const {channel,stop} = await enter(async () => {
    const listen = documentListener({role:'author',key,resident,session,onFailure:assert.fail})
    const channel = await listen(() => assert.fail('unexpected plugin launch'))
    const stop = await openSocket(paths(root).socket+'.r', command => {
      assert.equal(command.action,'status')
      inspected.resolve()
      return {resident,attached,state:'connected'}
    })
    return {channel,stop}
  })
  try {
    const read = routeCommand(['read','--title','Fixture','--file-key',key], () => {
      assert.equal(currentRoute().hash,hash)
      assert.equal(attached,false)
      dispatches++
    })
    await Promise.race([inspected.promise,read])
    await routeCommand(['end-author','--session',session], () => {
      assert.equal(currentRoute().hash,hash)
      assert.equal(dispatches,0)
      attached = false
      channel.session(null)
    })
    await read
    assert.equal(dispatches,1)
  } finally { await stop(); await channel.close() }
})

test('neither a late positive probe nor a delayed yield can retire the current reader', {
  skip:process.platform === 'win32', timeout:10000
}, async t => {
  const {root,enter} = await fixture(t)
  const driver = simulate(root)
  driver.document.fileKey = key
  const title = driver.document.root.name
  const launch = driver.launch
  driver.launch = async options => ({...await launch(options),readPairingCode:async () => driver.code})
  const job = {action:'read',target:{title,fileKey:key},request:{kind:'index'},once:false}
  const first = await enter(() => start(job,{root,driver,autoReader:true,claimTimeout:2000}))
  try {
    const now = process.hrtime.bigint
    let offset = 0n
    const clock = t.mock.method(process.hrtime,'bigint',() => now()+offset)
    driver.routeHealth = async ({signal}) => {
      assert.ok(signal instanceof AbortSignal)
      // The helper can report success before the delayed timeout callback runs.
      offset = 31_000_000_000n
      return {ready:true,inactive:true,registered:true,launchVerified:false,route:'selected'}
    }
    try {
      await assert.rejects(enter(() => yieldReader(root,title,key,{driver},true)), /pairing-deferred/)
    } finally { clock.mock.restore() }
    await assert.rejects(enter(() => reuse(paths(root).socket, {
      action:'reader-yield',titleHash:digest(title),fileHash:hash,forAuthor:true,
      reader:first.session,reads:first.read,deadline:deadline(-1)
    })),/pairing-deferred/)
    const next = await enter(() => run(job,{root,driver,launch:assert.fail}))
    assert.equal(next.session,first.session)
    assert.equal(driver.launches,1)
  } finally {
    await enter(() => run({action:'end-reads',session:first.session},{root,driver}))
    await Promise.all(driver.plugins)
  }
})
