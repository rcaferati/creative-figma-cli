import { observedResult } from './observed-append.mjs'
import { isDeepStrictEqual as equal } from 'node:util'
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { check } from './commands.mjs'
import { digest, read, uuid, stamp } from './local.mjs'
import { privateDir, writePrivate } from './private-platform.mjs'

const hash = value => digest(JSON.stringify(value))
const file = dir => join(dir, 'browser-proof.json')
const exists = path => !!lstatSync(path, { throwIfNoEntry: false })

// Compare the observing dispatch's live instance with the permit, never
// with the planning read. A different editor is not a server save receipt.
export function browserObservation({ dir, plan, instance }) {
  const issued = read(join(dir, 'issued.json'))
  if (!plan.binding || issued.operation !== plan.operation || !equal(issued.binding, plan.binding) ||
      typeof issued.instance !== 'string' || !issued.instance || typeof instance !== 'string' || !instance) {
    return 'unknown'
  }
  return instance === issued.instance ? 'issuing-editor' : 'different-editor'
}

// A finished native result identifies what to inspect after an interruption.
// This ID witness never proves state, completion or verification. Like the other
// journal records this is evidence against mistakes, not a hostile local user.
export function checkpoint(ctx, result) {
  const { plan, dir, instance } = ctx
  const { operation, binding } = plan
  const issued = read(join(dir, 'issued.json'))
  check(binding && equal(binding, issued.binding) && instance === issued.instance &&
    issued.operation === operation && uuid(issued.checkpoint), 'draft-checkpoint-invalid')
  const data = { version: 1, operation, digest: ctx.digest, binding, checkpoint: issued.checkpoint,
    instance, result, at: stamp() }
  writePrivate(file(dir), JSON.stringify({ ...data, sha256: hash(data) }) + '\n', true)
  return proof(dir, plan, issued, result)
}

export function proof(dir, plan, issued, ack) {
  check(exists(file(dir)), 'draft-checkpoint-missing')
  const { sha256, ...data } = read(file(dir))
  check(data.version === 1 && sha256 === hash(data) && data.digest === hash(plan) &&
    equal(data.binding, plan.binding) && equal(data.binding, issued?.binding) &&
    data.operation === plan.operation && issued.operation === data.operation &&
    data.instance === issued.instance && data.checkpoint === issued.checkpoint && uuid(data.checkpoint) &&
    Date.parse(data.at) >= Date.parse(issued.at) && (!ack || equal(data.result, ack)), 'draft-checkpoint-invalid')
  return data
}

// Pass only ID associations to the trusted runtime. A marker lookup requires
// a live object carrying that same ID. Nothing is written into Figma metadata.
export function associations(root, binding) {
  const rows = []
  const ids = new Set()
  function put(node, tag, value) {
    const key = node + '/' + tag
    check(/^\d+:\d+$/.test(node) && !ids.has(key), 'draft-checkpoint-invalid')
    ids.add(key)
    rows.push([node, 'creative-figma-' + tag, value])
  }
  for (const [folder, action] of [['operations','explore'], ['promotions','promote']]) {
    const base = join(root, folder)
    if (!exists(base)) continue
    for (const operation of readdirSync(privateDir(base)).filter(uuid)) {
      const dir = privateDir(join(base, operation))
      const recovered = join(dir,'recovered.json')
      const observed = action === 'explore' && !exists(file(dir)) && exists(recovered) && read(recovered)
      if (!exists(file(dir)) && !observed?.observation) continue
      const { plan, digest } = read(join(dir, 'plan.json'))
      if (!equal(plan.binding, binding)) continue
      check(plan.operation === operation && plan.action === action && digest === hash(plan), 'draft-checkpoint-invalid')
      const ack = join(dir, action === 'explore' ? 'created.json' : 'promoted.json')
      const issued = read(join(dir, 'issued.json'))
      const { result, checkpoint } = observed ? observedResult(dir,plan,issued,observed)
        : proof(dir, plan, issued, exists(ack) && read(ack))
      if (action === 'explore') {
        const { pageId, frameIds, derivations, members } = result
        const suffix = plan.appendTo ? '-' + operation : ''
        put(pageId, 'operation' + suffix, operation)
        put(pageId, 'completed' + suffix, JSON.stringify({ operation, checkpoint, pageId, frameIds, derivations, members }))
      } else {
        if (plan.destination.create) put(result.destination.id, 'promotion', operation)
        for (const { source, copy } of result.copies) {
          put(copy, 'promotion', operation)
          put(copy, 'source', source)
        }
      }
    }
  }
  return rows
}
