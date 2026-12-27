// A forward model for native geometry. No renderer, journal, editor or transport.
// The generator never invokes the verifier to decide whether a case is valid.
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { verifyCopy, verifyRenderedCopy, roundedSourceInk } from '../src/verify-copy.mjs'
import { digest } from '../src/local.mjs'
import { hash, checkSelection, comparePromotion, confirmPair } from '../src/promotion-evidence.mjs'
import { verifyPaintCrops } from '../src/paint-proof.mjs'
import { verifyDerivation } from '../src/derive-proof.mjs'

const types = ['TEXT', 'RECTANGLE', 'ELLIPSE', 'VECTOR']
const boundaries = [0, 128, 1024, 4096, 8192, 16384, 32768, 65536, 131072]
const f = Math.fround
const fixed = (x, y) => [[1, 0, x], [0, 1, y]]

function generate(seed) {
  // xorshift32. All state is local to this case so a failure is reproducible.
  let x = seed
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 2 ** 32
  }
}

function scenario(seed, i) {
  const random = generate((seed + Math.imul(i + 1, 0x9e3779b9)) >>> 0 || 1)
  const int = n => Math.floor(random() * n)
  const point = () => {
    const b = boundaries[int(boundaries.length)]
    return (random() < .5 ? -1 : 1) * (b + [-512, -1, 0, 1, int(1024)][int(5)]) || 0  // JSON has one zero
  }
  const a = [point(), point()], b = [point(), point()]
  if (i % 3 !== 2) b[i % 3] = a[i % 3]
  const c = [point(), point()]
  const type = types[i % types.length]
  const depth = 1 + int(4)
  const offsets = Array.from({ length: depth }, () => [f(1 + random()*90), f(1 + random()*90)])
  const inset = [f(random()*3), f(random()*3)]
  const width = f(8 + random()*84), height = f(5 + random()*33)
  function tree(prefix, [x, y]) {
    const id = prefix + ':1'
    const root = { x, y, width: 1024, height: 1024 }
    const layers = [{ ...root, id, parentId: null, type:'FRAME', visible:true,
      relativeTransform:fixed(x,y), absoluteBoundingBox:{ ...root }, absoluteRenderBounds:{ ...root } }]
    for (const [j,[u,v]] of offsets.entries()) {
      const parent = layers.at(-1)
      const last = j === depth-1
      const box = { x:f(parent.absoluteBoundingBox.x + u), y:f(parent.absoluteBoundingBox.y + v),
        width:last ? width : 896-j*128, height:last ? height : 896-j*128 }
      // Round the two ends independently from the same hidden local edges.
      const left = f(box.x + inset[0]), top = f(box.y + inset[1])
      const paint = last ? { x:left, y:top, width:f(f(box.x + width - .25) - left),
        height:f(f(box.y + height - .25) - top) } : { ...box }
      layers.push({ id: prefix + ':' + (j+2), parentId:parent.id, type:last ? type : 'FRAME',
        x:u, y:v, width:box.width, height:box.height, relativeTransform:fixed(u,v),
        visible:true, opacity:1, fills:[{ type:'SOLID', color:{ r:.2,g:.4,b:.3 } }],
        absoluteBoundingBox:box, absoluteRenderBounds:paint,
        ...(last && type === 'TEXT' && { characters:'AB', fontName:{ family:'Inter', style:'Regular' },
          segments:[{ start:0, end:2, fontSize:14 }] }),
        ...(last && type === 'VECTOR' && { vectorPaths:[{ data:'M0 0L8 5', windingRule:'NONZERO' }] }) })
    }
    return {id, layers}
  }
  return { type, a:tree(1,a), b:tree(2,b), c:tree(3,c), same:tree(4,a) }
}

function derive(a,b) {
  const ref = { kind:'sources', sources:[{target:a.id, path:[{id:'7:1'},{id:a.id}], layers:a.layers}] }
  return verifyDerivation(ref, {pageId:'8:1', frames:[b]},
    [{source:a.id,copy:b.id,frame:b.id,parent:'8:1'}])[0].mapping
}

const changes = {
  position: n => { n.x += 1e-6 },
  width: n => { n.width += 1e-6 },
  opacity: n => { n.opacity -= .001 },
  color: n => { n.fills[0].color.r += .001 },
  transform: n => { n.relativeTransform[0][2] += 1e-6 },
  positionAndTransform: n => { n.relativeTransform[1][2] = (n.y += 1/512) },
  visibility: n => { n.visible = false },
  parent: n => { n.parentId = '7:8' },
  layout: n => { n.absoluteBoundingBox.x += .25 },
  paint: n => { n.absoluteRenderBounds.y -= .25 },
  extent: n => { n.absoluteRenderBounds.width += .25 },
  missing: n => { n.absoluteRenderBounds = null },
  reuse: (n,a) => { n.id = a.layers.at(-1).id }
}
function mutations(type) {
  return { ...changes, ...(type === 'TEXT' && {
    string:n=>{ n.characters = 'BA' }, face:n=>{ n.fontName.style = 'Bold' },
    segment:n=>{ n.segments[0].fontSize++ }
  }), ...(type === 'VECTOR' && { path:n=>{ n.vectorPaths[0].data += ' Z' } }) }
}

// A flat field has no edge that could explain a single changed sample.
function raster(pixel) {
  function chunk(type, data) {
    const b = Buffer.alloc(data.length + 12)
    b.writeUInt32BE(data.length)
    b.write(type, 4)
    data.copy(b, 8)
    b.writeUInt32BE(crc32(b.subarray(4,-4)), b.length-4)
    return b
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(16)
  header.writeUInt32BE(16,4)
  header[8] = 8
  header[9] = 2
  const rows = Buffer.alloc(16*49)
  if (pixel !== undefined) rows[49*Math.floor(pixel/16) + 3*(pixel%16) + 1] = 1
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))])
}

// The outline here is constructed geometrically, independently of the
// verifier. At a quarter turn the left side is the anchor minus height.
function rotated(seed, i) {
  const random = generate((seed ^ Math.imul(i+1, 0x27d4eb2d)) >>> 0)
  const offset = f(10 + random()), y = f(4 + random())
  const quarter = i % 2 === 0
  const x = (i % 3 ? 1 : -1) * (i % 24 * 4600) || 0
  function tree(prefix, origin) {
    const id = prefix + ':1', root = { x:origin, y:0, width:16, height:16 }
    const box = { x:f(origin + offset - (quarter ? 6 : 4)), y:quarter ? y : y - 3,
      width:quarter ? 6 : 4, height:quarter ? 4 : 3 }
    return {id,layers:[
      { ...root, id, type:'FRAME', parentId:null, relativeTransform:fixed(origin,0),
        absoluteBoundingBox:{...root}, absoluteRenderBounds:{...root} },
      { id:prefix+':2', parentId:id, type:'RECTANGLE', x:offset, y, width:4, height:quarter ? 6 : 3,
        relativeTransform:quarter ? [[0,-1,offset],[1,0,y]] : [[-1,0,offset],[0,-1,y]],
        rotation:quarter ? -90 : 180, absoluteBoundingBox:{...box}, absoluteRenderBounds:{...box} }
    ]}
  }
  return [tree(1,0), tree(2,x)]
}

// Generate both edges from the unrounded world coordinate. The verifier
// sees only local geometry and the two independently rounded endpoints.
function outlined(seed, i, png) {
  const random = generate((seed ^ Math.imul(i+1, 0x45d9f3b)) >>> 0)
  const x = f(3 + random()), y = f(3 + random())
  const width = f(6 + random()), height = f(6 + random())
  const offset = (i%2 ? 1 : -1) * (boundaries[1+Math.floor(i/2)%8] + (i%3-1)*16)
  const type = i%5 === 0 ? 'RECTANGLE' : i%5 === 1 ? 'VECTOR' : 'ELLIPSE'
  const align = ['INSIDE','CENTER','OUTSIDE'][i%3]
  const expansion = align === 'INSIDE' ? 0 : align === 'CENTER' ? 0.5 : 1
  const flat = { rotation:0, opacity:1, isMask:false, visible:true, effects:[] }
  function tree(prefix, origin) {
    const id = prefix+':1'
    const root = { x:origin, y:0, width:16, height:16 }
    const box = { x:f(origin+x), y, width, height }
    const left = f(origin+x-expansion), top = f(y-expansion)
    const paint = { x:left, y:top, width:f(f(origin+x+width+expansion)-left), height:f(f(y+height+expansion)-top) }
    return { id, width:16, height:16, layers:[
      { ...root,...flat,id,type:'FRAME',parentId:null,relativeTransform:fixed(origin,0),absoluteBoundingBox:root },
      { ...flat,id:prefix+':2',type,parentId:id,x,y,width,height,relativeTransform:fixed(x,y),
        fills:i%7 ? [] : [{type:'SOLID'}], strokeWeight:1,strokeAlign:align,
        strokes:[{type:'SOLID',visible:true,opacity:1}], absoluteBoundingBox:box,absoluteRenderBounds:paint,
        ...(type==='VECTOR' && { vectorPaths:[{ data:'M0 0L4 4',windingRule:'NONZERO' }] }),
        ...(type==='ELLIPSE' && { arcData:{startingAngle:0,endingAngle:f(Math.PI*2),innerRadius:0} }) }
    ]}
  }
  const a=tree(1,0), b=tree(2,offset)
  const refs={ kind:'sources', sources:[{target:a.id,path:[{id:'7:1'},{id:a.id}],layers:a.layers}] }
  const claims=[{source:a.id,copy:b.id,frame:b.id,parent:'8:1'}]
  const prove = () => verifyDerivation(refs,{pageId:'8:1',frames:[b]},claims,
    (_pin,_entry,pairs,world) => verifyPaintCrops({...a,png},{...b,png},pairs,world))
  return { prove, mutate() {
    const n=b.layers[1]
    if (i%4===0) n.strokeWeight+=0.00001
    else if (i%4===1) n.absoluteRenderBounds.width+=0.25
    else if (i%4===2) n.strokes[0].opacity-=0.0001
    else n.width+=0.0001
    prove()
  } }
}

// Cross phase boundaries with independent quantization at approval,
// issuance, observation and readback. The editor tests exercise transport,
// actual journal files, revision, lost replies and interrupt recovery.
function workflow(seed, i, png) {
  const x = 8192 + ((seed + i) % 23000)
  const type = ['RECTANGLE','ELLIPSE','VECTOR'][i%3]
  function frame(prefix, position, drift) {
    const id = prefix + ':1', name = 'Control'
    const root = { x:position, y:0, width:16, height:16 }
    const box = { x:position+2, y:2, width:8, height:8 }
    // An older entry may sit across a power-of-two boundary from the source.
    const step = 2 ** (Math.floor(Math.log2(box.x)) - 23)
    return { id,name,width:16,height:16,layers:[
      { ...root, name, id, type:'FRAME', parentId:null, relativeTransform:fixed(position,0),
        absoluteBoundingBox:{...root}, absoluteRenderBounds:{...root} },
      { id:prefix+':2', parentId:id, name:'shape', type, x:2, y:2, width:8, height:8,
        opacity:1, relativeTransform:fixed(2,2), absoluteBoundingBox:box,
        absoluteRenderBounds:{...box,width:8+drift*step},
        ...(type === 'VECTOR' && {vectorPaths:[{data:'M0 0L8 8',windingRule:'NONZERO'}]}) }
    ]}
  }
  const approved = frame(1,x,0), source = approved.id, encoded = png.toString('base64')
  const pick = { source,x,y:0,layerHash:hash(approved),pngHash:digest(png) }
  function destination(old, add) {
    const first = frame(3,x-96,old)
    const entries = add === undefined ? [first] : [first,frame(4,x,add)]
    const tags = entries.map(({id},k)=>({id,source:k ? source : '6:1',operation:k ? 'new' : 'old'}))
    return {id:'2:0',name:'Canon',stamp:'old',tags,draft:{pageId:'2:0',pageName:'Canon',
      order:entries.map(f=>f.id),frames:entries.map(f=>({...f,png:encoded}))}}
  }
  const sample = (node,dest) => ({data:{frames:[node]},pngs:[png],reference:null,
    scope:{reference:null,additional:[],destination:dest}})
  const prior = destination(0)
  const ctx = {plan:{operation:'new',picks:[pick],destination:{name:'Canon',hash:hash(prior)}},
    request:{frameIds:[source]},approved:sample(approved,prior),index:{pages:[],children:[]},registered:[]}
  const before = sample(frame(1,x,i%2),prior)
  const read = j => sample(frame(1,x,j%2),destination((i>>1)%2,(i>>2)%2))
  const observe = after => ({after,changes:comparePromotion(ctx,before,after)})
  const first = read(i), second = read(i+1)
  return { verify() {
    checkSelection(ctx,before)
    const a=observe(first), b=observe(second)
    confirmPair(a,b)
    if (b.changes.copies[0].mapping.length !== 2) throw Error('Incorrect mapping')
  }, mutate() {
    second.scope.destination.draft.frames[i%2].layers[1].opacity = .99
    observe(second)
  } }
}

export function stress({seed=0xcafe1234,cases=4096}={}) {
  if (!Number.isSafeInteger(cases) || cases < 1 || cases > 100000 ||
      !Number.isSafeInteger(seed) || seed < 0 || seed >= 2**32) throw new Error('Invalid seed or case count')
  const totals = {seed, cases, valid:0, falseRefusals:0, mutations:0, missedMutations:0,
    invalidControls:0, byCheck:{}, failures:{}, examples:[]}
  function observe(i, label, expected, check) {
    const metric = totals.byCheck[label] ??= {expected:expected ? 'accept' : 'reject',trials:0,errors:0}
    metric.trials++
    totals[expected ? 'valid' : 'mutations']++
    let reason
    try { check() } catch (e) {
      // A crash, including an unexpected refusal, cannot count as detection.
      if (!/^(copy-(bounds|layer|parent|pixels)-mismatch|copy-id-reused|render-unavailable|protected-state-changed|prior-entries-changed|confirmation-mismatch)$/.test(e.message)) throw e
      reason = e.message
    }
    if (expected === !reason) return !reason
    metric.errors++
    totals[expected ? 'falseRefusals' : 'missedMutations']++
    const key = label + '/' + (reason || 'accepted')
    totals.failures[key] = (totals.failures[key] ?? 0) + 1
    if (totals.examples.length < 12) totals.examples.push({i, key})
    return !reason
  }
  function copy(a,b) {
    const mapping = verifyCopy(a,b,b.layers[0])
    if (mapping.length !== a.layers.length || mapping.some(({source,copy},j) =>
      source !== a.layers[j].id || copy !== b.layers[j].id)) throw Error('Incorrect mapping')
  }
  const blank = raster(), contrast = raster(8*16+8)
  for (let i=0;i<cases;i++) {
    const {a,b,c,same,type} = scenario(seed,i)
    const outline = outlined(seed,i,contrast)
    if (observe(i,'outlined',true,outline.prove)) observe(i,'outlined/change',false,outline.mutate)
    else totals.invalidControls++
    const [original,turned] = rotated(seed,i)
    if (observe(i,'rotated',true,()=>copy(original,turned))) {
      turned.layers[1].relativeTransform[0][2] += 1/1024
      observe(i,'rotated/transform',false,()=>copy(original,turned))
    } else totals.invalidControls++
    if (i < 4096) {
      const path = workflow(seed,i,blank)
      if (observe(i,'workflow',true,path.verify)) observe(i,'workflow/style',false,path.mutate)
      else totals.invalidControls++
    }
    // Independently remeasure each view of the same tree. A round trip and
    // a two-leg move must preserve the same identity mapping as a direct move.
    observe(i,'identity',true,()=>copy(a,same))
    const ok = observe(i,'move',true,()=>copy(a,b))
    observe(i,'inverse',true,()=>copy(b,a))
    observe(i,'second-leg',true,()=>copy(b,c))
    observe(i,'direct',true,()=>copy(a,c))
    const derived = observe(i,'derive',true,()=>derive(a,b))
    if (i < 256) {
      const frame = (id,x) => ({id,width:16,height:16,layers:[{id,type:'FRAME',parentId:null,x,y:0}]})
      const check = png => verifyRenderedCopy(frame('5:1',0),frame('6:1',100),{x:100,y:0},blank,png)
      if (observe(i,'render',true,()=>check(blank))) {
        observe(i,'render/pixel',false,()=>check(raster(i)))
      } else totals.invalidControls++
    }
    // A refusal on the clean twin cannot give us credit for a mutation.
    if (!ok || !derived) totals.invalidControls++
    else {
      const edits = Object.entries(mutations(type))
      const [name, change] = edits[Math.floor(i/4)%edits.length]
      const altered = structuredClone(b)
      change(altered.layers.at(-1),a)
      observe(i,'move/'+name,false,()=>copy(a,altered))
      observe(i,'derive/'+name,false,()=>derive(a,altered))
    }
    if (type !== 'TEXT') {
      const after = structuredClone(a)
      const leaf = after.layers.at(-1)
      const axis = i%3 ? 'x' : 'y'
      const ink = leaf.absoluteRenderBounds
      const scale = Math.max(Math.abs(ink[axis]), Math.abs(ink[axis]+(axis==='x'?ink.width:ink.height)))
      const step = 2**(Math.floor(Math.log2(scale))-23)
      ink[axis] = f(ink[axis]+step)
      const reread = () => roundedSourceInk({frames:[a]}, {frames:[after]}, [{source:a.id}])
      if (observe(i,'reread',true,reread)) {
        leaf.opacity = .99
        observe(i,'reread/opacity',false,reread)
      } else totals.invalidControls++
    }
  }
  return {...totals, falseRefusalRate: totals.falseRefusals/totals.valid,
    missedMutationRate:totals.mutations ? totals.missedMutations/totals.mutations : null}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values} = parseArgs({options:{seed:{type:'string'},cases:{type:'string'}}})
  const report = stress(Object.fromEntries(Object.entries(values).map(([k,v])=>[k,Number(v)])))
  console.log(JSON.stringify(report,null,2))
  if (report.falseRefusals || report.missedMutations || report.invalidControls) process.exitCode = 1
}
