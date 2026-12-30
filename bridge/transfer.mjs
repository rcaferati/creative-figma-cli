// Same ceilings in the serialized editor, receiver, proposal and journal.
// The host checks actual UTF-8 bytes, including the final envelope.
export const limits = Object.freeze({
  transfer:160 * 1024 * 1024, part:4 * 1024 * 1024, file:32 * 1024 * 1024,
  frame:30 * 1024 * 1024, frames:64, layers:80000, reserve:4 * 1024 * 1024
})

function transport(limits) {
  // TextEncoder is unavailable in the Desktop plugin sandbox. JSON.stringify
  // escapes unpaired surrogates. Count pairs once, even across wire parts.
  function fits(text, limit) {
    if (text.length <= limit / 3) return true
    let bytes = text.length
    for (let i = 0; i < text.length && bytes <= limit; i++) {
      const code = text.charCodeAt(i)
      if (code < 128) continue
      bytes += code < 2048 ? 1 : 2
      if (code >= 0xd800 && code <= 0xdbff) i++
    }
    return bytes <= limit
  }
  async function sendEvidence(route, value, send) {
    // Only the read-only observer has a draft AND the existing page's
    // complete sibling evidence. Neither should consume the other's budget.
    const result = route === 'complete' && value.state?.append?.trees && value.result
    const draft = result?.draft ?? result
    if (draft?.frames) {
      const reply = await transmit('batch', draft, send, limits.frame)
      if (reply.accepted !== 'batch') throw Error('invalid-task')
      const marker = { batch:draft.pageId }
      value = { ...value, result:result.draft ? { ...result, draft:marker } : marker }
    }
    const key = route === 'complete' ? 'result' : 'before'
    const capture = value[key]?.source ?? value[key]
    if (capture?.additionalImages) {
      const reply = await transmit('witnesses', capture.additionalImages, send, limits.file)
      if (reply.accepted !== 'witnesses') throw Error('invalid-task')
      const { additionalImages, ...rest } = capture
      const stripped = { ...rest, witnesses:additionalImages.length }
      value = { ...value, [key]:value[key].source ? { ...value[key], source:stripped } : stripped }
    }
    return transmit(route, value, send, limits.transfer)
  }
  async function transmit(route, value, send, limit) {
    const text = JSON.stringify(value)
    const size = limits.part
    if (text.length <= size) return send(route, text)
    if (!fits(text, limit)) throw Error('payload-too-large')
    let parts = 0
    for (let i = 0; i < text.length; i += size) {
      const reply = await send('part', JSON.stringify({ route, index: parts, text: text.slice(i, i + size) }))
      if (reply.received !== ++parts) throw Error('invalid-task')
    }
    return send(route, JSON.stringify({ parts, units: text.length }))
  }
  // Only the authenticated claim carries the expected Desktop key. Never
  // put it in the staged program, a task, or a persisted observation.
  sendEvidence.keySignal = (claim, actual) => !claim.expectedKey ? 'unverified'
    : !actual ? 'unavailable' : actual === claim.expectedKey ? 'matching' : 'mismatch'
  sendEvidence.monitor = (check, post) => {
    check.limits = limits
    check.entry = async data => {
      check()
      const reply = await post('entry', data)
      if (reply.accepted !== data.frame.id || reply.index !== data.index) throw Error('invalid-task')
      check()
    }
    let last = 0
    check.progress = async (kind, completed, total) => {
      // Report completed native work, never idle pulses. Coalesce small roots.
      if (completed < total && completed > 1 && completed % 8 && Date.now() - last < 5000) return
      check()
      const reply = await post('progress', { kind, completed, total })
      if (reply.completed !== completed) throw Error('invalid-task')
      last = Date.now()
      check()
    }
  }
  return sendEvidence
}

export const transfer = transport(limits)
export const stagedTransfer = '(' + transport + ')(' + JSON.stringify(limits) + ')'
