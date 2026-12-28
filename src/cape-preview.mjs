import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { check, sourceRequest } from './commands.mjs'
import { digest, home, privateDir } from './local.mjs'
import { resolveRecipe } from './onboarding.mjs'
import { preparePrint } from './print-cli.mjs'

// Only use the engine paired with this CLI. Never load code from the
// caller's project or shell, or silently switch engines after a failure.
const pinned = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).dependencies?.['cape-render']
async function engine() {
  check(pinned, 'cape-render-not-installed')
  const entry = import.meta.resolve('cape-render/src/render.mjs')
  const manifest = JSON.parse(readFileSync(new URL('../package.json', entry)))
  check(manifest.name === 'cape-render' && manifest.version === pinned, 'cape-render-version-mismatch')
  return import(entry)
}

export function needsPreview(values, checked, paired = !!pinned) {
  return paired && !checked && !values['native-only'] && !values.derive &&
    ['apply','index','reference','from-node'].every(key => values[key] === undefined)
}

const strings = ['recipe','out','scale','options','fonts','inputs','sources','frame']
const flags = ['children','agent']
export async function previewCommand(args, signal) {
  const {values, tokens} = parseArgs({ args, tokens:true, allowPositionals:false,
    options:Object.fromEntries([...strings,...flags].map(k => [k,{type:flags.includes(k)?'boolean':'string'}])) })
  check(tokens.length === Object.keys(values).length, 'unexpected-options')
  check(values.inputs === undefined || values.sources === undefined, 'conflicting-source-inputs')
  const ids = values.sources === undefined ? undefined : sourceRequest(values.sources).targets
  const original = resolveRecipe(values.recipe)
  const {renderCommand} = await engine()
  // Keep even a first-ever preview separate from an empty home reserved
  // for browser setup. Browser setup must still be able to claim that home.
  const out = values.out ?? join(privateDir(resolve(home())+'-previews',true), randomUUID())
  const argv = [original, '--scene', '--out', out]
  for (const k of ['scale','options','fonts','inputs','frame']) {
    if (values[k] !== undefined) argv.push('--'+k+'='+values[k])
  }
  for (const k of flags) if (values[k]) argv.push('--'+k)
  const timeout = AbortSignal.timeout(90000)
  let dir
  try {
    if (ids) {
      dir = mkdtempSync(join(tmpdir(),'cape-ids-'))
      const path = join(dir,'inputs.json')
      writeFileSync(path, JSON.stringify({sourceIds:ids}), {mode:0o600,flag:'wx'})
      argv.push('--inputs',path)
    }
    // Both preview and automatic proposal preparation go through this path.
    // Leave the editor profile and its sign-in workflow out of local rendering.
    const report = await renderCommand(argv, signal ? AbortSignal.any([signal,timeout]) : timeout).catch(error=>{
      if (process.platform === 'darwin' && ['browser-missing','headless-shell-required'].includes(error.message)) {
        throw Error('preview-engine-required',{cause:error})
      }
      throw error
    })
    const frame = report.image?.frame ?? (report.frames === 1 ? 1 : undefined)
    const imagePath = join(report.directory,frame ? 'frame-'+String(frame).padStart(2,'0')+'.png' : report.comparison)
    return {...report, renderer:'cape-render', rendererVersion:pinned, imagePath, recipePath:original,
      documentWrites:0, writeAuthority:false}
  } finally {
    if (dir) {
      try { unlinkSync(join(dir,'inputs.json')) } catch (e) { if(e.code!=='ENOENT') throw e }
      rmdirSync(dir)
    }
  }
}

export async function previewProposal(input, values, targets, signal) {
  const args = ['--recipe',input.recipe]
  if (values.options !== undefined) args.push('--options='+values.options)
  if (targets.length) args.push('--sources',targets.join(','))
  const report = await previewCommand(args,signal)
  try {
    check(report.print?.path, 'cape-print-unavailable')
    const pair = ['check-print','--recipe',input.recipe,'--print',report.print.path]
    const checked = preparePrint(pair)
    check(checked.optionsHash === digest(JSON.stringify(input.options)) &&
      checked.idsHash === digest(JSON.stringify(targets)) && checked.printHash === report.print.sha256,
      'print-plan-mismatch')
    return {report, checked, execution:pair[2]}
  } catch (error) {
    error.localPreview = report
    throw error
  }
}
