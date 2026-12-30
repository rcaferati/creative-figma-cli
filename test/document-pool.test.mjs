import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { simulate } from './support/driver.mjs'
import { editor, drawTwin } from './support/drawing.mjs'
import { temporaryHome } from './support/home.mjs'
import { digest, paths, initialize, idle } from '../src/local.mjs'
import { host } from '../src/pool-host.mjs'
import { locked, lookup } from '../src/pool.mjs'
import { run } from '../src/main.mjs'
import { start } from '../src/session.mjs'
import { reuse } from '../src/socket.mjs'
import { startAuthor } from '../src/author.mjs'
import { prepareExplore } from '../src/explore.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { inspect } from '../src/journal.mjs'

const desktop = (name,fn) => test(name,{skip:process.platform==='win32', timeout:20000},async t=>{
  const {root,cleanup} = temporaryHome('cf-concurrent-')
  initialize(root)
  const pool = await host(root,{number:0,idle:30000})
  const {generation} = await lookup(root)
  const code = () => readFileSync(paths(root).code,'utf8')
  const source = code()
  const docs = ['A','B'].map(letter=>{
    const key = letter.repeat(22)
    const driver = simulate(root)
    driver.routeHealth = async () => ({ready:true,inactive:true,registered:true,launchVerified:false,route:'selected'})
    driver.document.fileKey = undefined
    const stats = editor(driver.document)
    const title = driver.document.root.name
    const launch = driver.launch
    driver.launch = async options=>({...await launch(options),readPairingCode:async()=>driver.code})
    const enter = (fn,signal)=>locked(root,digest(key),generation,fn,signal)
    const job = {action:'read',once:false,target:{title,fileKey:key},request:{kind:'index'}}
    const read = (once=false)=>enter(()=>run({...job,once},{root,driver,launch:job=>start(job,{root,driver,autoReader:true,claimTimeout:2000})}))
    const stop = session=>enter(()=>run({action:'end-reads',session},{root,driver}))
    const control = job=>reuse(paths(root).socket+'.r',job)
    const runtime = {driver,backgroundKey:key,launchResident:job=>
      startAuthor(root, job.from,{...job,driver,resident:true,claimTimeout:3000})}
    const recipe = join(root,letter+'.mjs')
    writeFileSync(recipe,'export '+drawTwin.toString())
    const propose = ()=>enter(()=>prepareExplore(root,{'native-only':true, title,page:'Draft',
      recipe,options:JSON.stringify({caption:letter}),'from-node':'1:2'},runtime))
    const apply = (proposal,wait)=>enter(()=>runReadyWrite(root,{
      operation:proposal.plan.operation,backgroundKey:key,recipe
    },runtime,async receipt=>{
      assert.equal(receipt.writeAuthority,false)
      await wait?.()
      return {operation:proposal.plan.operation,approve:proposal.digest}
    }))
    return {key,enter,read,stop,driver,stats,propose,apply,control}
  })
  try { await fn({root,docs,generation}) }
  finally {
    assert.equal(code(),source)
    await pool.stop()
    await Promise.all(docs.flatMap(d=>d.driver.plugins))
    assert.equal(code(),idle)
    cleanup()
  }
})

desktop('legacy authors cannot register even when they echo the current coordinator build', async ({docs:[a],root})=>{
  const {currentRoute} = await import('../src/local.mjs')
  const {createConnection} = await import('node:net')
  const {packets} = await import('../src/pool-wire.mjs')
  const {randomUUID} = await import('node:crypto')
  await a.enter(async ()=>{
    const {directory,hash,generation,build} = currentRoute()
    const socket = createConnection(join(directory,'control'))
    try {
      const response = await new Promise((resolve,reject)=>{
        const send = packets(socket,resolve,()=>reject(Error('no registration response')))
        send({action:'register',hash,generation,build,role:'author',resident:randomUUID()})
      })
      assert.deepEqual(response,{error:'resident-handoff-required'})
      assert.deepEqual((await lookup(root)).entries,[])
    } finally { socket.destroy() }
  })
})

desktop('two same-title readers share the entry, never the session or the launch',async ({docs:[a,b],root})=>{
  const [one,two,three] = await Promise.all([a.read(),b.read(),a.read()])
  assert.equal(one.session,three.session)
  assert.notEqual(two.session,three.session)
  assert.equal(a.driver.launches,1)
  assert.equal(b.driver.launches,1)
  assert.deepEqual((await lookup(root)).entries.map(x=>x.hash).sort(),[digest(a.key),digest(b.key)].sort())
  await assert.rejects(a.stop(two.session),/reader-session-mismatch/)
  await a.stop(one.session)
  assert.equal((await b.read()).session,two.session)
  await b.stop(two.session)
})

desktop('a stalled request serializes only its document and cancelled work never starts',async ({docs:[a,b],generation,root})=>{
  const entered = Promise.withResolvers(), gate = Promise.withResolvers()
  const first = a.enter(()=>{entered.resolve();return gate.promise})
  await entered.promise
  const controller = new AbortController()
  let started = false
  const second = a.enter(()=>{started=true},controller.signal)
  const pending = assert.rejects(second)
  assert.equal(await b.enter(()=>42),42)
  controller.abort()
  await pending
  gate.resolve()
  await first
  await delay(10)
  assert.equal(started,false)
  await assert.rejects(locked(root,digest(a.key),'0'.repeat(64),()=>{}))
  assert.equal((await lookup(root)).generation,generation)
})

desktop('independent authors retain their challenges, write grants, evidence and shutdown',async ({docs:[a,b],root})=>{
  a.driver.document.fileKey = a.key
  Object.defineProperty(b.driver.document,'fileKey',{get(){throw Error('restricted')}})
  const [left,right] = await Promise.all([a.propose(),b.propose()])
  assert.equal(left.plan.documentHash,digest(a.key))
  assert.equal(right.plan.documentHash,digest(b.key))
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const first = a.apply(left,()=>{entered.resolve();return release.promise})
  await Promise.race([entered.promise,first])
  try {
    assert.equal((await b.apply(right)).status,'verified')
    assert.equal(a.stats.pages,0)
    assert.equal(b.stats.pages,1)
    assert.equal(inspect(root,right.plan.operation).status,'verified')
    assert.equal((await lookup(root)).entries.length,2)
    const duplicate = assert.rejects(a.apply(left),/operation-not-prepared/)
    release.resolve()
    await duplicate
  } finally {release.resolve()}
  assert.equal((await first).status,'verified')
  assert.equal(a.stats.pages,1)
  assert.equal(a.driver.launches,1)
  assert.equal(b.driver.launches,1)
  for (const doc of [a,b]) await doc.enter(async()=>{
    const info = await doc.control({action:'status'})
    assert.equal(info.attached,false)
    assert.equal(info.writeAuthority,false)
    await doc.control({action:'stop',resident:info.resident})
  })
})

// Exercise actual independent CLI processes, including the race to own one
// port. The temporary installation substitutes only the native driver and port.
test('separate projects cold-start once per key and route explicit handles', {
  skip:process.platform !== 'darwin', timeout:30000
},async()=>{
  const {cpSync,mkdirSync} = await import('node:fs')
  const {execFile} = await import('node:child_process')
  const {promisify} = await import('node:util')
  const {root,cleanup} = temporaryHome('pool-cli-')
  const cwd = join(root,'cli')
  const {manifest} = initialize(root)
  const settings = join(root,'Library','Application Support','Figma')
  mkdirSync(settings,{recursive:true})
  writeFileSync(join(settings,'settings.json'),JSON.stringify({localFileExtensions:[
    {lastKnownName:'Creative Figma Bridge',lastKnownPluginId:'creative-figma-bridge-local',manifestPath:manifest}
  ]}))
  for (const path of ['package.json','bin','src','bridge']) {
    cpSync(new URL('../' + path, import.meta.url), join(cwd,path), {recursive:true})
  }
  const transport = join(cwd,'src','receiver.mjs')
  const source = readFileSync(transport,'utf8')
  assert.match(source,/number = port/)
  // All competing hosts must contend for the same port, like the manifest.
  const {createServer} = await import('node:net')
  const probe = createServer()
  await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve))
  const port = probe.address().port
  await new Promise(resolve=>probe.close(resolve))
  writeFileSync(transport,source.replace('number = port','number = '+port))
  mkdirSync(join(cwd,'desktop'))
  writeFileSync(join(cwd,'desktop','mac.mjs'),[
    'import {simulate} from '+JSON.stringify(new URL('./support/driver.mjs',import.meta.url).href),
    "import {appendFileSync} from 'node:fs'",
    // Cold reads probe reachability before an owner exists.
    'export async function health({title,backgroundKey,signal}) {',
    "  if (title !== 'Last Light' || !/^(A{22}|B{22})$/.test(backgroundKey) || signal.aborted) throw Error('wrong probe')",
    '  return {ready:true}',
    '}',
    'export async function launch(opts) {',
    "  appendFileSync(process.env.HOME+'/launches',opts.backgroundKey[0])",
    '  const driver = simulate(process.env.HOME)',
    '  driver.document.fileKey = undefined',
    '  return {...await driver.launch(opts),readPairingCode:()=>driver.code}',
    '}'
  ].join('\n'))
  function client(letter) {
    const project = join(root,letter)
    mkdirSync(project)
    const env = {HOME:root,CREATIVE_FIGMA_HOME:root,PATH:process.env.PATH,TMPDIR:process.env.TMPDIR}
    const cli = async (...args)=>JSON.parse((await promisify(execFile)(process.execPath,
      [join(cwd,'bin','creative-figma'),...args],{cwd:project,env,timeout:14000})).stdout)
    const key = letter.repeat(22)
    const read = ()=>cli('read','--title','Last Light','--file-key',key)
    const recipe = join(project,'drawing.mjs')
    writeFileSync(recipe,'export '+drawTwin.toString())
    const propose = ()=>cli('explore','--native-only','--title','Last Light','--page','Draft',
      '--from-node','1:2','--recipe',recipe,'--background-key',key)
    const status = ()=>cli('resident','status','--background-key',key)
    return {cli,key,read,propose,status}
  }
  const a = client('A'), b = client('B')
  try {
    const [first,other,next] = await Promise.all([a.read(),b.read(),a.read()])
    assert.equal(first.session,next.session)
    assert.notEqual(first.session,other.session)
    assert.equal(first.documentHash,digest(a.key))
    assert.equal(other.documentHash,digest(b.key))
    assert.equal(readFileSync(join(root,'launches'),'utf8').split('').sort().join(''),'AB')
    await assert.rejects(a.cli('end-reads'),/document-target-required/)
    await assert.rejects(b.cli('read','--title','Last Light','--file-key',b.key,'--session',first.session),/conflicting-session/)
    assert.equal((await b.cli('read','--title','Last Light','--session',first.session)).session,first.session)
    assert.equal((await a.cli('session-status','--session',other.session)).session,other.session)
    await b.cli('end-reads','--session',first.session)
    assert.equal((await b.read()).session,other.session)
    await a.cli('end-reads','--session',other.session)
    const [left,right] = await Promise.all([a.propose(),b.propose()])
    const [one,two] = await Promise.all([a.status(),b.status()])
    assert.equal(one.from,left.plan.operation)
    assert.equal(two.from,right.plan.operation)
    assert.notEqual(one.resident,two.resident)
    await assert.rejects(a.cli('resident','status'),/document-target-required/)
    await assert.rejects(b.cli('resident','attach','--resident',one.resident,'--from',two.from),/document-mismatch/)
    assert.equal((await a.cli('resident','stop','--resident',two.resident)).stopped,true)
    assert.equal((await a.status()).resident,one.resident)
    assert.equal((await b.cli('resident','stop','--resident',one.resident)).stopped,true)
  } finally {
    const list = await lookup(root)
    for (const item of list?.entries ?? []) if(item.resident) {
      await a.cli('resident','stop','--resident',item.resident).catch(()=>{})
    } else if(item.session) {
      await a.cli('end-reads','--session',item.session).catch(()=>{})
    }
    for(let i=0;i<90 && readFileSync(paths(root).code,'utf8')!==idle;i++) await delay(50)
    await delay(120)
    assert.ok(readFileSync(paths(root).code,'utf8')===idle,'cleanup failed')
    cleanup()
  }
})

desktop('replacing the reader in one document preserves the other and rejects expired routes',async ({docs:[a,b],root})=>{
  const [left,right] = await Promise.all([a.read(),b.read()])
  const old = a.driver.endpoints.find(path=>path.endsWith('/claim'))
  assert.ok(old)
  const proposal = await a.propose()
  assert.equal((await lookup(root)).entries.length,2)
  assert.equal(proposal.plan.documentHash,digest(a.key))
  assert.equal((await b.read()).session,right.session)
  assert.notEqual(left.session,right.session)
  const source = readFileSync(paths(root).code,'utf8')
  const origin = source.match(/http:\/\/localhost:\d+/)[0].replace('localhost','127.0.0.1')
  for (const path of [old, '/pair', old.replace('/claim','/task/authorize')]) {
    const response = await fetch(origin+path,{method:'POST',headers:{'x-creative-figma':'a'.repeat(64)},body:'{}'})
    assert.equal(response.status,403)
  }
  assert.equal(a.stats.pages,0)
  await b.stop(right.session)
  await a.enter(async()=>{
    const info = await a.control({action:'status'})
    assert.equal(info.writeAuthority,false)
    await a.control({action:'stop',resident:info.resident})
  })
})

desktop('a mismatched second plugin cannot receive a first read or disturb the first document',async ({docs:[a,b]})=>{
  const left = await a.read()
  b.driver.document.fileKey = a.key
  await assert.rejects(b.read(),/document-mismatch|plugin-context-mismatch/)
  assert.equal((await a.read()).session,left.session)
  await a.stop(left.session)
})

desktop('an older coordinator cannot provide the writer even for an already prepared round', async ({docs:[a],root})=>{
  const {currentRoute,withRoute} = await import('../src/local.mjs')
  const proposal = await a.propose()
  const operation = proposal.plan.operation
  await a.enter(async () => {
    const {resident} = await a.control({action:'status'})
    const stale = {...currentRoute(),writerIdentity:undefined}
    await assert.rejects(withRoute(stale,()=>runReadyWrite(root,{
      operation,backgroundKey:a.key,recipe:join(root,'A.mjs')
    },{driver:a.driver,launchResident:assert.fail},assert.fail)),/resident-handoff-required/)
    assert.equal((await a.control({action:'status'})).resident,resident)
    assert.equal(inspect(root,operation).status,'prepared')
    assert.equal(a.stats.pages,0)
    await a.control({action:'stop',resident})
  })
})

desktop('a conflicting author key stops before the first baseline and preserves the other session',async ({docs:[a,b],root})=>{
  const left = await a.read()
  b.driver.document.fileKey = a.key
  await assert.rejects(b.propose(),/document-mismatch/)
  assert.equal(b.stats.pages,0)
  assert.equal(b.driver.code,undefined)
  assert.ok(!b.driver.endpoints.some(path=>path.endsWith('/next') || path.includes('/task/')))
  assert.equal(readFileSync(paths(root).code,'utf8').includes(b.key),false)
  assert.equal((await a.read()).session,left.session)
  await a.stop(left.session)
})

desktop('the next cold pair waits for restoration after a one-shot read',async ({docs:[a,b],root})=>{
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const original = a.driver.launch
  a.driver.launch = async options=>{
    const desktop = await original(options)
    return {...desktop,closed:desktop.closed.then(()=>{
      entered.resolve()
      return release.promise
    })}
  }
  const first = a.read(true)
  await Promise.race([entered.promise,first])
  const second = b.read()
  try {
    const until = Date.now()+1000
    while ((await lookup(root)).entries.length < 2 && Date.now()<until) await delay(5)
    assert.equal((await lookup(root)).entries.length,2)
    assert.equal(b.driver.launches,0)
  } finally {release.resolve()}
  assert.equal((await first).reader,'closed')
  await b.stop((await second).session)
})

desktop('waiting before launch does not hold the launcher and warm reads never check the desktop',async ({docs:[a,b]})=>{
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  let probes = 0
  a.driver.health = async ()=>++probes === 1 ? {ready:false,reason:'figma-foreground'} : {ready:true}
  a.driver.pairingDelay = async ()=>{waiting.resolve();await release.promise}
  const pending = a.read()
  await waiting.promise
  let right
  try {
    right = await b.read()
    assert.equal(a.driver.launches,0)
  } finally { release.resolve() }
  const left = await pending
  a.driver.health = a.driver.routeHealth = b.driver.health = b.driver.routeHealth = ()=>assert.fail('warm read consulted AX')
  assert.equal((await a.read()).session,left.session)
  assert.equal((await b.read()).session,right.session)
  await Promise.all([a.stop(left.session),b.stop(right.session)])
})

desktop('a confirmed pre-press refusal parks the registered launch while another document pairs',async ({docs:[a,b]})=>{
  const launch = a.driver.launch
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  let attempts = 0
  a.driver.launch = async opts=>{
    if (++attempts === 1) {
      await opts.onReady({documentKey:'unavailable'})
      throw Error('pair-start-interrupted')
    }
    return launch(opts)
  }
  a.driver.pairingDelay = async ()=>{waiting.resolve();await release.promise}
  const pending = a.read()
  await Promise.race([waiting.promise,pending])
  let right
  try { right = await b.read() } finally { release.resolve() }
  const left = await pending
  assert.equal(attempts,2)
  assert.equal(a.driver.launches,1)
  assert.equal(b.driver.launches,1)
  await Promise.all([a.stop(left.session),b.stop(right.session)])
})

desktop('lost idle poll reconnects through the proxy while a second document remains usable',async ({root,docs:[a,b]})=>{
  const [left,right] = await Promise.all([a.read(),b.read()])
  const [status,other] = await Promise.all([
    a.enter(()=>run({action:'reconnect',session:left.session},{root,driver:a.driver})),
    b.read()
  ])
  assert.equal(status.state,'connected')
  assert.equal(status.reconnects,1)
  assert.equal(other.session,right.session)
  assert.equal((await a.read()).session,left.session)
  assert.equal(a.driver.launches,1)
  assert.equal(a.driver.endpoints.filter(url=>url==='/pair').length,1)
  assert.equal(a.stats.pages+b.stats.pages,0)
  await Promise.all([a.stop(left.session),b.stop(right.session)])
})

desktop('expired lock cannot dispatch later, nor can a stale generation borrow a new reader',async ({root,generation,docs:[a]})=>{
  const {deadline} = await import('../src/availability.mjs')
  const {revalidateRoute} = await import('../src/pool.mjs')
  const {currentRoute,withRoute} = await import('../src/local.mjs')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0
  const first = a.enter(()=>{entered.resolve();return release.promise})
  await entered.promise
  try {
    await assert.rejects(locked(root,digest(a.key),generation,()=>calls++,undefined,deadline(35)),/route-owner-busy/)
  } finally { release.resolve() }
  await first
  await a.enter(async()=>{
    await assert.rejects(revalidateRoute(root,'wrong'),/document-mismatch/)
    await assert.rejects(withRoute({...currentRoute(),generation:'a'.repeat(64)},()=>revalidateRoute(root,a.key)),/stale-coordinator/)
  })
  assert.equal(calls,0)
})

desktop('an ambiguous menu command or unconfirmed cleanup cannot be resumed',async ({docs:[a]})=>{
  for (const reason of ['dispatch-interrupted','background-plugin-unconfirmed','route-restore-unconfirmed','reporting-restore-failed']) {
    let calls=0
    a.driver.launch=async options=>{
      calls++
      await options.onReady({documentKey:'unavailable'})
      throw Error(reason)
    }
    await assert.rejects(a.read(),{message:reason})
    assert.equal(calls,1)
    assert.equal(a.stats.pages,0)
    await delay(10)
  }
})

desktop('one interrupted keyed read can resume on the original channel, never on a replacement',async ({root,docs:[a]})=>{
  const {openSocket} = await import('../src/socket.mjs')
  const {documentListener} = await import('../src/pool.mjs')
  const {randomUUID} = await import('node:crypto')
  const original = randomUUID()
  await a.enter(async()=>{
    const listener = documentListener({role:'reader',key:a.key,session:original,onFailure:assert.fail})
    const server = await listener(()=>assert.fail('unexpected HTTP request'))
    let calls=0, mode
    const stop = await openSocket(paths(root).socket,job=>{
      assert.equal(job.action,'read')
      calls++
      if (mode==='refused') throw Error('document-mismatch')
      if (calls===1 || mode==='twice') throw Error('reader-disconnected')
      return {documentHash:digest(a.key),session:mode==='replaced'?randomUUID():original}
    })
    const read = ()=>run({action:'read',target:{title:a.driver.document.root.name,fileKey:a.key},
      once:false,request:{kind:'index'}},{root,driver:a.driver,launch:()=>assert.fail('unexpected launch')})
    try {
      assert.equal((await read()).session,original)
      assert.equal(calls,2)
      for (mode of ['twice','replaced','refused']) {
        calls=0
        await assert.rejects(read(),mode==='refused'?/document-mismatch/:/reader-disconnected/)
        assert.equal(calls,mode==='refused'?1:2)
      }
    } finally {stop();await server.close()}
  })
})
