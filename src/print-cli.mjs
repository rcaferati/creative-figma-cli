import { lstatSync, readFileSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { check } from './commands.mjs'
import { digest } from './local.mjs'
import { recipe } from './plan.mjs'
import { resolveRecipe } from './onboarding.mjs'
import { readPrint } from './print-recipe.mjs'

function regular(path, limit=1048576) {
  const s=lstatSync(path,{throwIfNoEntry:false})
  check(s?.isFile() && s.size>0 && s.size<=limit,'missing-print-artifact')
  return readFileSync(path)
}

// Same loader for offline checking and the normal proposal path. No editor,
// grant or journal is needed until the caller explicitly requests an operation.
export function preparePrint(args) {
  const command=args[0]
  check(['check-print','explore','apply','approve'].includes(command),'invalid-print-command')
  const pair=flag=>{
    const i=args.indexOf(flag)
    check(i>0 && i===args.lastIndexOf(flag) && !args.some(s=>s.startsWith(flag+'=')) &&
      args[i+1] && !args[i+1].startsWith('--'),'print-and-recipe-required')
    return flag==='--recipe' ? resolveRecipe(args[i+1]) : resolve(args[i+1])
  }
  const original=pair('--recipe'), path=pair('--print'), base=dirname(path)
  if(command==='check-print') check(args.length===5,'unexpected-options')
  const bytes=regular(path), p=readPrint(path,bytes)
  check(digest(regular(original))===p.hashes.recipe,'recipe-changed')
  const get=(name,limit)=>regular(join(base,name),limit)
  let m
  try {m=JSON.parse(get('render.json',16*1048576))} catch { throw Error('invalid-print-receipt') }
  const layout=get('layout.json',16*1048576)
  check(m?.kind==='local-render' && m.version===1 && m.print===digest(bytes) &&
    isDeepStrictEqual(p.hashes,m.hashes) && m.layoutHash===p.layoutHash &&
    digest(layout)===p.layoutHash &&
    m.selection===p.selection && p.roots===m.returned?.length &&
    Array.isArray(m.frames) && m.frames.length===p.frames.length &&
    p.frames.every((h,i)=>m.frames[i]?.sha256===h &&
      digest(get('frame-'+String(i+1).padStart(2,'0')+'.png',56*1048576))===h) &&
    p.comparison===m.comparison?.sha256 && digest(get('comparison.png',56*1048576))===p.comparison,
    'print-evidence-changed')
  const drawing=JSON.parse(layout)
  const notices=drawing.warnings??[]
  check(Array.isArray(notices)&&notices.length===m.warningCount,'print-evidence-changed')
  const input=p.language==='svg'?path:original
  const compiled=recipe(input)
  if(p.language==='compat') check(compiled.sha256===p.hashes.recipe,'recipe-changed')
  if(command==='explore'){
    check(!args.some(s=>/^--(options|sources|from-node|index|reference|derive|apply|native-only)(=|$)/.test(s)) &&
      !(p.sourceIds.length && args.includes('--blank')),'conflicting-print-options')
    args.push('--options',JSON.stringify(p.options))
    if(p.sourceIds.length) args.push('--sources',p.sourceIds.join(','))
    // A drawing with no input layers can start a separate page in a
    // populated document. Only an explicit --blank asserts an empty file.
  }
  args[args.indexOf('--recipe')+1]=input
  args.splice(args.indexOf('--print'),2)
  return {kind:'checked-local-print',language:p.language,frames:p.frames.length,roots:p.roots,selection:p.selection,
    recipePath:original,printPath:path,recipeHash:p.hashes.recipe,executionHash:compiled.sha256,printHash:digest(bytes),
    optionsHash:p.hashes.options,idsHash:digest(JSON.stringify(p.sourceIds)),
    references:p.sourceIds.length,writeAuthority:false,documentWrites:0,
    fidelity:{...compiled.fidelity,localWarnings:m.warningCount,checked:'offline',nativeVerified:false,
      examples:notices.slice(0,5).map(({id,code})=>({id,code})),
      warnings:[...(compiled.fidelity?.warnings??[]),...(m.warningCount?['inspect-local-warnings']:[]),
        ...(p.selection==='children'?['all-returned-roots-will-be-created']:[])]}}
}
