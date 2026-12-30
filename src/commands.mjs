import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

export const help = [
  'Creative Figma CLI',
  '  creative-figma --version  (or -v)',
  '  creative-figma guide  (offline walkthrough and bundled recipe)',
  '  creative-figma skill [install --dir EXISTING_SKILL_ROOT]',
  '  creative-figma setup [--title NAME [--file-key KEY] | --config PATH] [--json] [--manual]',
  '    Setup automatically imports a missing bridge, even with --json. Figma and its file picker may take focus.',
  '    Use --manual to skip automatic import. The older --auto-import flag is equivalent to the default.',
  '  creative-figma setup --browser [--file-key KEY [--title NAME] [--open] [--background [--allow-dock]]] [--json]',
  '    Use a separate private CREATIVE_FIGMA_HOME for Chrome. Only setup opens Chrome.',
  '    On macOS --background reuses a running owner. Explicit --allow-dock permits a cold Chrome launch.',
  '    CREATIVE_FIGMA_FONT_TIMEOUT_MS sets the font wait at browser startup (0 to 30000 ms, default 30000).',
  '  creative-figma browser status | browser stop  (dedicated profile only)',
  '  creative-figma init',
  '  creative-figma health [--title NAME [--file-key KEY | --background-key KEY]]',
  '  creative-figma probe --title NAME [--file-key KEY]',
  '  creative-figma pair --title NAME [--persistent]',
  '  creative-figma pair --persistent --title NAME --background-key KEY  (pair and read the initial index)',
  '  creative-figma read [NODE_ID|ALIAS] --title NAME [--file-key KEY | --pair-code CODE]',
  '                      [--scope children|text|layers|render] [--once | --session UUID]',
  '  creative-figma read --sources ID[,ID...] [--native] --title NAME [--session UUID]  (ordered, read-only source set)',
  '  creative-figma end-reads [--session UUID]',
  '  creative-figma author --from UUID [--background-key KEY]  (pair to an existing exploration and keep this process running)',
  '    Experimental. A ready preflight does not confirm plugin startup. Pairing never grants write permission.',
  '  creative-figma end-author --session UUID',
  '    Author sessions support review, revision, promotion and reconciliation. Every write is independently verified.',
  '  creative-figma resident start --from UUID [--background-key KEY] [--document]',
  '    --document accepts new recipes on the same file. Desktop requires a key. Chrome requires a bound owner.',
  '  creative-figma resident status [--background-key KEY]',
  '  creative-figma resident hold --resident UUID  (keep a managed Desktop connection for 10 minutes while preparing work)',
  '  creative-figma resident release --resident UUID  (resume normal idle checks, without stopping the bridge)',
  '  creative-figma resident attach --resident UUID --from UUID  (start an author session without relaunching)',
  '    Use end-author --session UUID to detach. Reattaching creates a new session ID.',
  '  creative-figma resident stop --resident UUID',
  '  creative-figma session-status --session UUID  (inspect the existing reader or author connection)',
  '  creative-figma reconnect --session UUID  (reconnect the paired plugin without replaying work)',
  '    Desktop automatically reuses the document resident for proposals, writes and verification.',
  '    Use --background-key KEY for hands-off pairing and keyed recovery on live Desktop commands.',
  '    Continue with context and revise. Add to the same page by ID. Reserve --page NEW for an explicit separate page.',
  '  creative-figma preview --recipe FILE|night-bloom|last-light [--out DIR] [--agent [--frame N]] [--sources IDS | --inputs FILE] [--options JSON] [--fonts FILE] [--scale N] [--children]',
  '  creative-figma check-print --recipe FILE --print PRINT',
  '  New drawings use bundled CAPE Render by default. Reuse --recipe FILE --print PRINT for explore and apply. Use --native-only on explore for native recipes.',
  '  creative-figma explore --title NAME --destination PAGE_ID [--from-node ID | --sources IDS [--derive]] --recipe FILE [--options JSON]',
  '  creative-figma explore --title NAME --page NEW [--blank | --from-node ID] --recipe FILE|night-bloom|last-light [--options JSON]',
  '  creative-figma explore --title NAME --page NEW --sources ID[,ID...] [--derive] --recipe FILE|stack-sources [--options JSON]',
  '  creative-figma explore --title NAME --page NEW --index RECEIPT --reference RECEIPT [--derive] --recipe FILE [--options JSON]',
  '  creative-figma auth status | manual | autonomous | revoke  (revoke switches to Manual)',
  '  creative-figma auth scoped (--file-key KEY [--page-id ID] | --session UUID) [--minutes 1..1440]',
  '    Autonomous by default in this private CLI home. Scoped expires after 60 minutes by default.',
  '    The operator enables automation in a terminal. Scoped Desktop files require --background-key.',
  '  creative-figma apply --operation ID [--recipe FILE|ALIAS [--print PRINT]] [--background-key KEY | --session UUID]',
  '    Use the current policy. Every write gets live preflight, one permit and an independent read.',
  '  creative-figma approve --operation ID [--recipe FILE|night-bloom|last-light] [--background-key KEY | --session UUID]  (operator terminal only)',
  '    Pair and verify first. Only the exact verified proposal can prompt for approval.',
  '    Trusted hosts wait for approvalRequired on stderr before sending a grant over the private fd 3 pipe.',
  '  creative-figma context --operation ID  (local verified frames and eligible edits)',
  '  creative-figma focus (--operation ID | --receipt ID) [--frame ID] [--node ID | --name EXACT | --changed]',
  '                       [--depth 0..4] [--offset N] [--limit 1..100]  (offline, read-only)',
  '  creative-figma explore --apply OPERATION --recipe FILE  (separate host approval on fd 3)',
  '  creative-figma review --operation OPERATION [--session UUID | --background-key KEY]',
  '  creative-figma revise --from OPERATION --baseline review-UUID --frame ID --node ID',
  '                        --property characters|opacity|x|y|width|height|name|fill|fontSize|cornerRadius|strokeWeight --value JSON [--session UUID]',
  '  creative-figma revise --from OPERATION --baseline review-UUID',
  '                        (--edits JSON | --edits-file PATH) [--session UUID]',
  '    One ordered list of 1–64 {frame,node,property,value} assignments. Changes can be partial.',
  '  creative-figma revise --apply REVISION [--session UUID]  (separate host approval on fd 3)',
  '  creative-figma revise --verify REVISION [--background-key KEY]  (read only)',
  '  creative-figma promote --from OPERATION --baseline review-UUID|after-UUID --frame ID[,ID...]',
  '                         (--new-page NAME | --destination PAGE_ID) [--session UUID]',
  '  creative-figma promote --apply PROMOTION [--session UUID]  (separate host approval on fd 3)',
  '  creative-figma promote --status PROMOTION  (local journal)',
  '  creative-figma status  (local counts and operations needing attention)',
  '  creative-figma history  (local operations, newest first)',
  '  creative-figma inspect --operation ID  (local milestones and safe next step)',
  '  creative-figma reconcile --operation ID [--session UUID | --background-key KEY]  (fresh observation only, never replay a write)',
  'Use --config PATH instead of --title and --file-key to read an explicit JSON binding.',
  'Omit the node to list pages and top-level layers on the current page.',
  'Use --pair-code - to read the code from stdin. See docs/local.md for setup.'
].join('\n')

export function check(ok, reason) {
  if (!ok) throw new Error(reason)
}

function fields(value, allowed) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(k => allowed.includes(k))
}

const id = s => typeof s === 'string' && s.length <= 512 && /^I?\d+:\d+(;\d+:\d+)*$/.test(s)
export function sourceRequest(list, aliases = {}, native = false) {
  check(typeof list === 'string', 'invalid-source-list')
  const targets = list.split(',').map(k => Object.hasOwn(aliases, k) ? aliases[k] : k)
  check(validTargets(targets), 'invalid-source-list')
  return { kind: 'sources', targets, ...(native && { native: true }) }
}
function validTargets(targets) {
  return Array.isArray(targets) && targets.length >= 1 && targets.length <= 16 &&
    Array.from(targets).every(id) && new Set(targets).size === targets.length
}
const sessionId = s => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s)
export const sessionControl = action => action === 'session-status' || action === 'reconnect'
const key = s => typeof s === 'string' && /^[A-Za-z0-9]{1,128}$/.test(s)

// A background key pins the native editor during pairing only. Do not
// add it to a staged plugin target, proposal, receipt or reusable job.
export function backgroundBinding(backgroundKey) {
  if (backgroundKey === undefined) return {}
  check(key(backgroundKey), 'invalid-background-key')
  return { backgroundKey }
}

// A restricted plugin can lack fileKey. An older plugin that supplied no
// signal at all has not checked the claimed key and cannot bind a writer.
export function checkWriterIdentity(expected, signal) {
  check(signal !== undefined, 'resident-handoff-required')
  check(expected ? signal === 'matching' || signal === 'unavailable' : signal === 'unverified',
    'document-mismatch')
}
const title = s => typeof s === 'string' && s.length <= 256 && s.trim() === s && s && !/[\x00-\x1f\x7f]/.test(s)

export function validate(job) {
  const { action, target, request, code, once } = job ?? {}
  if (sessionControl(action)) {
    check(fields(job, ['action', 'session']) && Object.keys(job).length === 2, 'unexpected-options')
    check(sessionId(job.session), 'invalid-session')
    return job
  }
  if (job?.session !== undefined) {
    check(['read', 'end-reads'].includes(action) && sessionId(job.session), 'invalid-reader-session')
    if (action === 'end-reads') {
      check(fields(job, ['action', 'session']), 'unexpected-options')
      return job
    }
    check(!once && code === undefined && target?.fileKey === undefined, 'conflicting-session')
  }
  if (action === 'end-reads' || action === 'init') {
    check(fields(job, ['action']), 'unexpected-options')
    return job
  }
  check(['setup', 'probe', 'pair', 'health', 'read'].includes(action), 'unsupported-command')
  check(fields(job, action === 'read' ? ['action', 'target', 'request', 'code', 'once', 'session'] :
    action === 'pair' ? ['action', 'target', 'persistent', 'backgroundKey'] :
    action === 'health' ? ['action', 'target', 'backgroundKey'] :
    action === 'setup' ? ['action', 'target', 'json', 'autoImport'] : ['action', 'target']), 'unexpected-options')
  if (action === 'setup' && job.json !== undefined) check(typeof job.json === 'boolean', 'unexpected-options')
  if (action === 'setup' && job.autoImport !== undefined) check(typeof job.autoImport === 'boolean', 'unexpected-options')
  if (action === 'pair' && job.persistent !== undefined) check(job.persistent === true, 'unexpected-options')
  if (job.backgroundKey !== undefined) {
    check(action === 'health' || (action === 'pair' && job.persistent === true), 'persistent-pair-required')
    check(target !== undefined, 'exact-title-required')
    check(target?.fileKey === undefined, 'conflicting-targets')
    backgroundBinding(job.backgroundKey)
  }
  if ((action === 'health' || action === 'setup') && target === undefined) return job
  check(fields(target, ['title', 'fileKey']) && title(target.title), 'exact-title-required')
  if (target.fileKey !== undefined) check(action !== 'pair' && key(target.fileKey), 'invalid-file-key')
  if (action !== 'read') return job
  check(typeof once === 'boolean', 'invalid-once')
  if (code !== undefined) check(!target.fileKey && typeof code === 'string' && /^\d{8}$/.test(code), 'invalid-pair-code')
  check(request?.kind === 'index' ? fields(request, ['kind']) :
    request?.kind === 'sources' ? fields(request, ['kind', 'targets', 'native']) &&
      (request.native === undefined || request.native === true) && validTargets(request.targets) :
    fields(request, ['kind', 'target']) && ['children', 'layers', 'text', 'render'].includes(request.kind) &&
    id(request.target) && (request.kind !== 'children' || /^\d+:\d+$/.test(request.target)),
  'invalid-read-scope')
  return job
}

export function parse(args) {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h', 'help'].includes(args[0]))) return { action: 'help' }
  const [action, ...rest] = args
  const options = {}
  if (action === 'setup') options.json = options.manual = options['auto-import'] = { type: 'boolean' }
  if (action === 'pair') options.persistent = { type: 'boolean' }
  if (action === 'pair' || action === 'health') options['background-key'] = { type: 'string' }
  if (action === 'read' || action === 'end-reads' || sessionControl(action)) options.session = { type: 'string' }
  if (['setup', 'health', 'probe', 'pair', 'read'].includes(action)) {
    for (const k of ['title', 'file-key', 'config']) options[k] = { type: 'string' }
  }
  if (action === 'read') {
    options.sources = options.scope = options['pair-code'] = { type: 'string' }
    options.native = options.once = { type: 'boolean' }
  }
  const { values, positionals, tokens } = parseArgs({ args: rest, options, tokens: true, allowPositionals: true })
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name)
  check(new Set(flags).size === flags.length, 'duplicate-flag')
  check(!(values.manual && values['auto-import']), 'conflicting-import-options')
  check(positionals.length <= (action === 'read' ? 1 : 0), 'unexpected-argument')
  const handle = values.session === undefined ? {} : { session: values.session }
  if (sessionControl(action)) return validate({ action, session: values.session })
  if (['init', 'end-reads'].includes(action)) return validate({ action, ...handle })
  let config = { title: values.title, fileKey: values['file-key'] }
  if (values.config !== undefined) {
    check(config.title === undefined && config.fileKey === undefined && values['background-key'] === undefined, 'conflicting-targets')
    try { config = JSON.parse(readFileSync(values.config, 'utf8')) } catch { throw new Error('invalid-config') }
    check(fields(config, ['title', 'fileKey', 'aliases']) && title(config.title), 'invalid-config')
    if (config.aliases !== undefined) {
      check(config.aliases && Object.getPrototypeOf(config.aliases) === Object.prototype &&
        Object.entries(config.aliases).every(([k, v]) => /^[A-Za-z][\w-]{0,63}$/.test(k) && id(v)), 'invalid-aliases')
    }
  }
  if (action === 'health' && flags.length === 0) return { action }
  const output = values.json ? { json: true } : {}
  if (values.manual) output.autoImport = false
  if (values['auto-import']) output.autoImport = true
  if (values.persistent) output.persistent = true
  if (values['background-key'] !== undefined) output.backgroundKey = values['background-key']
  if (action === 'setup' && config.title === undefined && config.fileKey === undefined) return { action, ...output }
  const target = { title: config.title }
  if (config.fileKey !== undefined) target.fileKey = config.fileKey
  if (action !== 'read') return validate({ action, target, ...output })
  const node = positionals[0]
  const resolved = Object.hasOwn(config.aliases ?? {}, node) ? config.aliases[node] : node
  if (node === undefined) check(values.scope === undefined, 'scope-requires-target')
  if (values.sources !== undefined) check(node === undefined, 'conflicting-reference')
  check(!values.native || values.sources !== undefined, 'invalid-read-scope')
  const request = values.sources !== undefined ? sourceRequest(values.sources, config.aliases, values.native)
    : node === undefined ? { kind: 'index' } : { kind: values.scope ?? 'layers', target: resolved }
  let code = values['pair-code']
  check(values.session === undefined || !code, 'conflicting-session')
  if (code === '-') code = readFileSync(0, 'utf8').trim()
  return validate({ action, target, request, code, once: values.once ?? false, ...handle })
}
