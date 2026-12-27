import { rasterDigest } from './pixel-diff.mjs'
import { verify } from './verify.mjs'
import { verifyDrafts } from './verify-drafts.mjs'
import { limits, jsonSize } from './evidence-limits.mjs'
import { check } from './commands.mjs'

// One accumulator per dispatch, scoped by the existing private task ticket.
// Never concatenate two operations, skip a part, or resume a lost stream.
export function evidenceTransfer({ batch = false, captures = false } = {}) {
  const { part } = limits
  let pending, extra
  function capacity(route) {
    if (route === 'batch') return limits.frame
    if (route === 'witnesses') return limits.file
    return limits.transfer
  }
  return (path, body, phase) => {
    const route = path === '/part' ? body.route : path.slice(1)
    if (extra) check(extra.phase === phase && route === extra.route, 'unexpected-bridge-message')
    if (route === 'batch') check(batch && phase === 'bound', 'unexpected-bridge-message')
    if (route === 'witnesses') check(captures && ['bound','rechecking'].includes(phase), 'unexpected-bridge-message')
    if (path === '/part') {
      const { route, index, text } = body
      check(['preflight', 'authorize', 'complete', 'checkpoint', 'entry', 'batch', 'witnesses'].includes(route) &&
        Object.keys(body).length === 3 && typeof text === 'string' && text.length > 0 &&
        text.length <= part, 'unexpected-bridge-message')
      pending ??= { phase, route, parts: [], bytes: 0, units: 0 }
      const stream = pending
      check(phase === stream.phase && route === stream.route && index === stream.parts.length &&
        stream.units === index * part, 'unexpected-bridge-message')
      // Buffer encodes a split surrogate as two replacement characters.
      const last = stream.parts.at(-1)?.charCodeAt(part - 1)
      if (last >= 0xd800 && last <= 0xdbff && text.charCodeAt(0) >= 0xdc00 && text.charCodeAt(0) <= 0xdfff) stream.bytes -= 2
      stream.bytes += Buffer.byteLength(text)
      check(stream.bytes <= capacity(route), 'payload-too-large')
      stream.units += text.length
      stream.parts.push(text)
      return { received: stream.parts.length }
    }
    if (pending) {
      const stream = pending
      pending = undefined
      check(path === '/' + stream.route && phase === stream.phase && stream.parts.length >= 2 &&
        body?.parts === stream.parts.length && body.units === stream.units &&
        Object.keys(body).length === 2, 'unexpected-bridge-message')
      body = JSON.parse(stream.parts.join(''))
    }
    // Exactly one side transfer, consumed by the immediately following
    // envelope on this same ticket. No state survives a failed dispatch.
    if (route === 'batch' || route === 'witnesses') {
      check(jsonSize(body) <= capacity(route), 'payload-too-large')
      if (route === 'batch') {
        check(/^\d+:\d+$/.test(body.pageId) && Array.isArray(body.frames), 'invalid-draft-frames')
      } else check(Array.isArray(body) && body.length > 0 && body.length <= 10000, 'invalid-task')
      extra = { phase, kind:route, body, route:route === 'batch' ? 'complete'
        : captures === 'read' ? 'complete' : phase === 'rechecking' || captures === 'direct' ? 'authorize' : 'preflight' }
      return { accepted:route }
    }
    if (['complete','preflight','authorize'].includes(route)) {
      const result = route === 'complete' ? body.result : body.before
      const capture = result?.source ?? result
      // Digests are always derived here, never accepted on the wire.
      for (const sample of [result, result?.source]) {
        check(!sample || (!Object.hasOwn(sample,'additionalInk') && !Object.hasOwn(sample,'additionalImages')),
          'unexpected-bridge-message')
      }
      if (extra?.kind === 'batch') {
        const marker = result?.draft ?? result
        check(body.state?.append?.trees && marker?.batch === extra.body.pageId &&
          Object.keys(marker).length === 1, 'invalid-draft-frames')
        if (result.draft) result.draft = extra.body
        else body.result = extra.body
      } else if (extra) {
        check(capture?.witnesses === extra.body.length &&
          capture.additional?.length === extra.body.length, 'unexpected-bridge-message')
        delete capture.witnesses
        capture.additionalInk = extra.body.map((png, i) => {
          if (png === null) return null
          const tree = capture.additional[i]
          check(tree?.layers?.[0]?.type === 'FRAME', 'invalid-draft-frames')
          const request = { kind:'render', target:tree.target }
          const observed = verify(request, { ...tree, kind:'render', png })
          return rasterDigest(observed.png)
        })
      } else check(!Object.hasOwn(capture ?? {}, 'witnesses') &&
        !Object.hasOwn(result?.draft ?? result ?? {}, 'batch'), 'unexpected-bridge-message')
      extra = undefined
    }
    return { body }
  }
}

// Collect exactly one ordered destination per capture. Individual frames
// are checked immediately, before requesting the next export. The final
// envelope still goes through all normal page, tag, link and guard checks.
export function destinationStream(spec) {
  let frames = [], ids = new Set(), page, count, size = 0, layers = 0
  function reset() {
    frames = []
    ids.clear()
    page = count = undefined
    size = layers = 0
  }
  function add(data) {
    const { pageId, index, total, frame } = data
    check(spec && Object.keys(data).length === 4 && (spec.create || spec.id === pageId) &&
      index === frames.length && Number.isSafeInteger(total) && index < total && total <= limits.frames &&
      (!index || (pageId === page && count === total)) && !ids.has(frame?.id), 'destination-changed')
    const bytes = jsonSize(frame)
    check(bytes <= limits.frame && size + bytes <= limits.transfer, 'payload-too-large')
    const frameIds = [frame.id]
    verifyDrafts({ pageId, frameIds }, { pageId, pageName:spec.name, order:frameIds, frames:[frame] }, { destination:true })
    layers += frame.layers.length
    check(layers <= limits.layers, 'payload-too-large')
    for (const node of frame.layers) {
      check(!ids.has(node.id), 'destination-changed')
      ids.add(node.id)
    }
    page = pageId
    count = total
    frames.push(frame)
    size += bytes
    return { accepted:frame.id, index }
  }
  function finish(destination, envelope) {
    if (!frames.length) return
    const draft = destination?.draft
    check(destination?.id === page && draft?.pageId === page && frames.length === count &&
      draft.frames?.length === count && draft.order?.length === count && destination.tags?.length === count &&
      frames.every(({ id }, i) => id === draft.frames[i] && id === draft.order[i] &&
        id === destination.tags[i]?.id), 'destination-changed')
    check(size + jsonSize(envelope) - jsonSize(draft.frames) + count + 1 <= limits.transfer, 'payload-too-large')
    draft.frames = frames
    reset()
  }
  return { add, finish, reset }
}
