// The print is data. Only the fixed program becomes guest code.
// Paths and source bytes are never evaluated in this process.
import { basename, dirname, join } from 'node:path'
import { check, sourceRequest } from './commands.mjs'
import { digest } from './local.mjs'
import { arrange } from './print-layout.mjs'
import { program } from './print-program.mjs'
import { lstatSync,readFileSync } from 'node:fs'
import { isUtf8 } from 'node:buffer'

const object = a => a && typeof a === 'object' && !Array.isArray(a)
const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export function readPrint(path, bytes) {
  check(bytes.length <= 1048576 && basename(path) === 'print-'+digest(bytes)+'.json','print-changed')
  let p
  try { p = JSON.parse(bytes) } catch { throw Error('invalid-print') }
  check(p?.kind === 'cape-print' && [1,2].includes(p.version) && ['compat','svg'].includes(p.language) &&
    object(p.options) && Array.isArray(p.sourceIds) && sha(p.hashes?.recipe) &&
    digest(JSON.stringify(p.options)) === p.hashes.options && sha(p.layoutHash) && sha(p.comparison) &&
    ['frames','children'].includes(p.selection) && Number.isInteger(p.roots) && p.roots>=1 && p.roots<=8 &&
    Array.isArray(p.frames) && p.frames.length >= 1 && p.frames.length <= 32 && p.frames.every(sha) &&
    (p.selection==='children' || p.frames.length===p.roots),
    'invalid-print')
  if (p.sourceIds.length) {
    check(p.sourceIds.every(id=>typeof id === 'string' && !id.includes(',')) &&
      p.hashes.inputs === digest(JSON.stringify(p.sourceIds)), 'invalid-print-inputs')
    sourceRequest(p.sourceIds.join(','))
  } else check(p.hashes.inputs === undefined, 'invalid-print-inputs')
  if(p.version===2){
    check(p.language==='svg'&&p.elements===undefined&&Array.isArray(p.parts)&&p.parts.length>0&&
      p.parts.length<=32,'invalid-scene-parts')
    const parts=p.parts.map(part=>{
      check(sha(part?.sha256)&&Number.isInteger(part.bytes)&&part.bytes>0&&part.bytes<=524288,'invalid-scene-parts')
      const file=join(dirname(path),'scene-'+part.sha256+'.bin')
      const stat=lstatSync(file,{throwIfNoEntry:false})
      check(stat?.isFile()&&stat.size===part.bytes,'missing-scene-part')
      const data=readFileSync(file)
      check(data.length===part.bytes&&digest(data)===part.sha256,'scene-part-changed')
      return data
    })
    const scene=Buffer.concat(parts)
    check(isUtf8(scene),'invalid-scene-parts')
    try{p.elements=JSON.parse(scene)}catch{throw Error('invalid-scene-parts')}
  }else check(p.parts===undefined,'invalid-scene-parts')
  return p
}

export function compilePrint(path,bytes) {
  const p=readPrint(path,bytes)
  check(p.language==='svg'&&Array.isArray(p.elements)&&p.elements.length>0&&p.elements.length<=9999,'invalid-drawing-print')
  const {rows,metrics}=arrange(p)
  check(rows.length+metrics.basisFrames<10000,'print-layer-limit')
  const {source,batches}=program(rows)
  const warnings=[]
  if(metrics.texts)warnings.push('native-font-metrics')
  if(metrics.unmeasuredText)warnings.push('missing-local-text-box')
  if(metrics.arcs)warnings.push('elliptical-arcs-as-cubics')
  if(metrics.basisFrames)warnings.push('extra-editable-frames')
  if(metrics.skewed||metrics.basisFrames)warnings.push('skew-in-native-axes')
  if(metrics.relocatedRoots)warnings.push('separated-overlapping-roots')
  if(metrics.images)warnings.push('native-image-fill')
  return {source,sha256:digest(JSON.stringify([digest(bytes),source])),
    fidelity:{...metrics,parts:p.parts?.length??0,batches,layers:rows.length+metrics.basisFrames,warnings}}
}
