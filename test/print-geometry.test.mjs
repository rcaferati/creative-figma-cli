import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,symlinkSync,unlinkSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {digest} from '../src/local.mjs'
import {readPrint} from '../src/print-recipe.mjs'
import {program,drawingProgram} from '../src/print-program.mjs'
import {createRuntime} from '../src/recipe-runtime.mjs'
import {arrange} from '../src/print-layout.mjs'
import {vector,parsePath} from '../src/print-vector.mjs'

const parse=d=>{const ops=[];parsePath(d,(...args)=>ops.push(args));return ops}
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,a+' vs '+b)
test('path repetition, reflection, exponents and new subpaths',()=>{
  assert.deepEqual(parse('m1e1-2 3,4 h2 1 V7 z m-3.5 .5'),
    [['M',[10,-2]],['L',[13,2]],['L',[15,2]],['L',[16,2]],['L',[16,7]],['Z'],['M',[6.5,-1.5]]])
  assert.deepEqual(parse('M0 0 q3 6 6 0 t6 0 S20 2 22 0 s4 1 8 0'),[
    ['M',[0,0]],['C',[2,4],[4,4],[6,0]],['C',[8,-4],[10,-4],[12,0]],
    ['C',[12,0],[20,2],[22,0]],['C',[24,-2],[26,1],[30,0]]])
  near(vector({d:'M0 0 C0 100 100 100 100 0'}).height,75)
  for(const bad of ['','1 2','M0 0,','L1 1','M0 0Z1','M1 2 X3 4','M0 1 a1 1 0 2 0 4 5'])
    assert.throws(()=>parse(bad),/invalid-vector/)
})
test('elliptical arcs retain endpoints and tangents including compact flags',()=>{
  const path=parse('M10 0A10 10 0 010 10')
  assert.deepEqual(path.at(-1).at(-1),[0,10])
  near(path[1][1][0],10)
  near(path.at(-1)[2][1],10)
  assert.deepEqual(parse('M0 0 A1 1 0 0 1 0 0 a0 1 30 0 1 3 4'),[['M',[0,0]],['L',[3,4]]])
  const rotated=parse('M0 0a2 7 -25 1 0 -20 4')
  assert.deepEqual(rotated.at(-1)[3],[-20,4])
  assert.throws(()=>vector({d:'M0 0 H3'},null,{left:1}))
})
const layout=(...rows)=>arrange({elements:[['svg',0,{width:99,height:99},null],...rows],roots:1,sourceIds:[]})
test('inferred bounds rebase descendants once, including widths of strokes and measured text',()=>{
  const {rows:[,g,r,t]}=layout(['group',1,{x:7,y:11},null],
    ['rect',2,{x:-6,y:-13,width:5,height:6,stroke:'#fff',strokeWidth:4},null],
    ['text',2,{x:4,y:0,textAnchor:'middle',value:'Sky'},null,[16,15]])
  assert.deepEqual([g.x,g.y,g.width,g.height],[-1,-4,20,30])
  assert.deepEqual([r.x+g.x,r.y+g.y,t.x+g.x,t.y+g.y],[1,-2,3,11])
})
test('scaled stroked geometry retains unit axes and the full affine map',()=>{
  for(const m of [[-2,0,0,1,0,0],[0,3,1,2,1,4],[2,.3,.8,1.4,7,-2],[1,0,.4,1,0,0]]){
    const {rows:[,n],metrics}=layout(['rect',1,{transform:'matrix',x:5,y:2,width:10,height:12,stroke:'#ccc'},m])
    assert.equal(metrics.basisFrames,1)
    const [a,b,c,d,e,f]=m,[A,B,C,D]=n.basis,[u,v,w,z]=n.inner
    near(Math.hypot(A,B),1);near(Math.hypot(C,D),1)
    near((A*u+C*v)*n.width,10*a);near((B*u+D*v)*n.width,10*b)
    near((A*w+C*z)*n.height,12*c);near((B*w+D*z)*n.height,12*d)
    near(n.x,5*a+2*c+e);near(n.y,5*b+2*d+f)
  }
})
test('v2 rejects missing, changed and symlinked chunks even under a valid print hash',t=>{
  const root=mkdtempSync(join(tmpdir(),'print-check-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const sha=digest('[]'),part=join(root,'scene-'+sha+'.bin')
  const bytes=Buffer.from(JSON.stringify({kind:'cape-print',version:2,language:'svg',options:{},sourceIds:[],
    hashes:{recipe:sha,options:digest('{}')},layoutHash:sha,comparison:sha,selection:'frames',
    roots:1,frames:[sha],parts:[{sha256:sha,bytes:2}]}))
  const read=()=>readPrint(join(root,'print-'+digest(bytes)+'.json'),bytes)
  assert.throws(read,/missing-scene-part/)
  writeFileSync(part,'{}');assert.throws(read,/scene-part-changed/)
  writeFileSync(part,'[]');assert.deepEqual(read().elements,[])
  if(process.platform!=='win32'){
    unlinkSync(part)
    writeFileSync(join(root,'original'),'[]');symlinkSync('original',part)
    assert.throws(read,/missing-scene-part/)
  }
})
test('larger print envelope applies only to literal data in the fixed guest',async()=>{
  const msg='x'.repeat(1048577)
  const {source,batches}=program([{value:msg},{value:'a'}])
  assert.equal(batches,2)
  assert(drawingProgram(source))
  assert(!drawingProgram(source.replace('async function','async  function')))
  await assert.rejects(createRuntime('async function draw(){/*'+msg+'*/}'),/invalid-recipe-size/)
  await assert.rejects(createRuntime(source.replace('const blocks = ','const blocks = void ')),/invalid-recipe-size/)
})
