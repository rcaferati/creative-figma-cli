import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initialize, paths, ready, stageEntry } from '../src/local.mjs'
import { authCommand, automaticAuthorization } from '../src/authorization.mjs'
import { checkColdTitle, discoverDesktopHome, checkRegistration, desktopTitle } from '../src/desktop-home.mjs'

const posix = { skip:process.platform === 'win32' }
const mac = { skip:process.platform !== 'darwin' }
const cli = fileURLToPath(new URL('../bin/creative-figma', import.meta.url))
const invalid = /bridge-registration-unverified/

function fixture(t) {
  const user = realpathSync(mkdtempSync(join(tmpdir(), 'cf registered-')))
  t.after(() => rmSync(user, { recursive:true, force:true }))
  const settings = join(user, 'Library', 'Application Support', 'Figma', 'settings.json')
  mkdirSync(dirname(settings), { recursive:true })
  const root = join(user, 'other project', 'private')
  const fallback = join(user, '.creative-figma')
  const {manifest} = initialize(root)
  const entry = { lastKnownName:'Creative Figma Bridge', lastKnownPluginId:'creative-figma-bridge-local', manifestPath:manifest }
  function register(...list) {
    writeFileSync(settings, JSON.stringify({ windows:[{ title:'not a target' }], localFileExtensions:list }), {mode:0o644})
  }
  register({lastKnownName:'Another plugin'}, entry)
  function run(cwd, args, explicit) {
    const env = { HOME:user, PATH:process.env.PATH, TMPDIR:tmpdir() }
    if (explicit) env.CREATIVE_FIGMA_HOME = explicit
    const child = spawnSync(process.execPath, [cli,...args], { env, cwd, timeout:10000, encoding:'utf8' })
    assert.ifError(child.error)
    return child
  }
  return { user, settings, root, fallback, entry, register, run }
}

test('a keyed request uses the open title after a rename without changing the tab', posix, t => {
  const {user,settings,entry} = fixture(t)
  const tab = {title:'Five journeys',path:'/design/StudyKey5/Study?node-id=0-1'}
  const before = JSON.stringify({localFileExtensions:[entry],windows:[{activeTabPath:tab.path,tabs:[tab]}]})
  writeFileSync(settings,before)
  assert.equal(desktopTitle('Three journeys','StudyKey5',user),tab.title)
  assert.equal(readFileSync(settings,'utf8'),before)
})

test('a known title collision blocks cold navigation without redirecting a warm request', posix, t => {
  const {user,settings,entry} = fixture(t)
  const title = 'Shared title'
  const tabs = [{title,path:'/design/OtherKey/Study?node-id=1-1'}]
  const save = () => writeFileSync(settings, JSON.stringify({windows:[{tabs}],localFileExtensions:[entry]}))
  save()
  assert.equal(desktopTitle(title,'Expected',user),title)
  assert.throws(() => checkColdTitle(title,'Expected',user),/document-mismatch/)
  assert.doesNotThrow(() => checkColdTitle('Unopened','Expected',user))
  tabs.push({title,path:'/file/Expected/Study'})
  save()
  // Same-title tabs still require unique proof in the live editor.
  assert.doesNotThrow(() => checkColdTitle(title,'Expected',user))
})

test('finds a registered private installation without creating or repairing a second one', posix, t => {
  const {user,root,fallback,settings,register} = fixture(t)
  assert.equal(discoverDesktopHome(user),root)
  assert.equal(checkRegistration(root,{user}),'matched')
  assert.equal(existsSync(fallback),false)
  initialize(fallback)
  assert.equal(discoverDesktopHome(user),root)
  register()
  assert.equal(discoverDesktopHome(user),fallback)
  assert.equal(checkRegistration(root,{user,required:false}),'missing')
  assert.throws(() => checkRegistration(root,{user}), /bridge-registration-required/)
  rmSync(settings)
  assert.equal(discoverDesktopHome(user),fallback)
})

test('the registered resident may own code, and the unused default must be strictly idle', posix, t => {
  const {user,root,fallback} = fixture(t)
  initialize(fallback)
  const reset = stageEntry(ready(root),'/* active */')
  assert.equal(discoverDesktopHome(user),root)
  assert.throws(() => ready(root),/bridge-not-idle/)
  const other = stageEntry(ready(fallback),'/* also active */')
  assert.equal(discoverDesktopHome(user),fallback)
  assert.throws(() => checkRegistration(fallback,{user}), /bridge-home-mismatch/)
  other()
  reset()
  assert.equal(discoverDesktopHome(user),root)
})

test('history, explicit policy, hidden files and browser homes cannot be silently abandoned', posix, async t => {
  const {user,fallback,root} = fixture(t)
  initialize(fallback)
  for (const name of ['operations','browser.json','authorization.lock','.other','bridge/extra']) {
    const path = join(fallback,name)
    writeFileSync(path,'preserve')
    assert.equal(discoverDesktopHome(user),fallback)
    assert.equal(readFileSync(path,'utf8'),'preserve')
    rmSync(path)
  }
  await authCommand(fallback,['manual'])
  assert.equal(discoverDesktopHome(user),fallback)
  assert.throws(() => automaticAuthorization(fallback,{}), /manual-approval-required/)
  assert.throws(() => checkRegistration(fallback,{user}), /bridge-home-mismatch/)
  assert.equal(existsSync(join(root,'authorization.json')),false)
})

test('rejects name collisions, duplicate, malformed, linked and oversized registrations', posix, t => {
  const {user,settings,entry,register} = fixture(t)
  const find = () => discoverDesktopHome(user)
  register(entry,entry)
  assert.throws(find,/bridge-registration-ambiguous/)
  for (const change of [{lastKnownName:'Other'}, {lastKnownPluginId:'old'}, {manifestPath:'bridge/manifest.json'},
    {manifestPath:entry.manifestPath.replace('/bridge/', '/foo/../bridge/')}, {manifestPath:undefined}]) {
    register({...entry,...change})
    assert.throws(find,invalid)
  }
  for (const raw of ['{', 'null', '{"localFileExtensions":{}}', ' '.repeat(8*1024*1024+1)]) {
    writeFileSync(settings,raw)
    assert.throws(find,invalid)
  }
  register(entry)
  chmodSync(settings,0o666)
  assert.throws(find,invalid)
  chmodSync(settings,0o644)
  renameSync(settings,settings+'.bak')
  symlinkSync(settings+'.bak',settings)
  assert.throws(find,invalid)
})

test('rejects an untrusted home even with the expected name and plugin ID', posix, t => {
  const {user,root,entry,register} = fixture(t)
  const find = () => discoverDesktopHome(user)
  const {manifest,code} = paths(root)
  for (const path of [root,dirname(code),manifest,code]) {
    chmodSync(path,0o755)
    assert.throws(find,invalid)
    chmodSync(path,[root,dirname(code)].includes(path) ? 0o700 : 0o600)
  }
  const alias = join(user,'alias')
  symlinkSync(dirname(root),alias)
  register({...entry,manifestPath:join(alias,'private','bridge','manifest.json')})
  assert.throws(find,invalid)
  register(entry)
  for (const path of [code,manifest]) {
    renameSync(path,path+'.saved')
    assert.throws(find,invalid)
    linkSync(path+'.saved',path)
    assert.throws(find,invalid)
    rmSync(path)
    writeFileSync(path,'different',{mode:0o600})
    assert.throws(find,invalid)
    renameSync(path+'.saved',path)
  }
  writeFileSync(join(root,'browser.json'),'{}')
  assert.throws(find,invalid)
})

test('independent CLIs reuse the original policy from two unrelated projects and honor explicit homes', mac, async t => {
  const {user,root,fallback,run} = fixture(t)
  initialize(fallback)
  await authCommand(root,['manual'])
  const policy = join(root,'authorization.json')
  const original = readFileSync(policy)
  for (const folder of ['Project A','Project B']) {
    const cwd = join(user,folder)
    mkdirSync(cwd)
    const result = run(cwd,['auth','status'])
    assert.equal(result.status,0,result.stderr)
    assert.equal(JSON.parse(result.stdout).mode,'manual')
    assert.equal(JSON.parse(run(cwd,['auth','status'],fallback).stdout).mode,'autonomous')
  }
  assert.deepEqual(readFileSync(policy),original)
  assert.equal(existsSync(join(fallback,'authorization.json')),false)
})

test('mismatch stops before forking a reader, helper startup, staging or writes', mac, t => {
  const {user,fallback,run} = fixture(t)
  initialize(fallback)
  const {code} = ready(fallback)
  const before = readFileSync(code)
  const health = run(user,['health'],fallback)
  assert.equal(health.status,2,health.stderr)
  assert.equal(JSON.parse(health.stdout).desktop.reason,'bridge-home-mismatch')
  for (const args of [['setup','--json'],['read','--once','--title','Example','--file-key','ExampleKey']]) {
    const result = run(user,args,fallback)
    assert.equal(result.status,1,result.stdout)
    const details = JSON.parse(result.stderr)
    assert.equal(details.error,'bridge-home-mismatch',result.stderr)
    assert.equal(details.queued,false)
    assert.doesNotMatch(result.stderr,/ExampleKey|other project/)
    assert.deepEqual(readFileSync(code),before)
  }
})

test('a registration change cannot redirect a pinned worker or leak into offline commands', mac, t => {
  const {user,root,entry,register,run} = fixture(t)
  const pinned = discoverDesktopHome(user)
  const other = join(user,'second')
  const {manifest} = initialize(other)
  register({...entry,manifestPath:manifest})
  assert.throws(() => checkRegistration(pinned,{user}), /bridge-home-mismatch/)
  assert.equal(pinned,root)
  register(entry,entry)
  assert.equal(JSON.parse(run(user,['auth','status']).stderr).error,'bridge-registration-ambiguous')
  assert.equal(run(user,['--version']).status,0)
  assert.equal(run(user,['guide']).status,0)
  assert.equal(run(user,['auth','status'],root).status,0)
})
