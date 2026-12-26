// This function is serialized as the complete entry point of a development
// build. No eval, script messages, UI frame, file switching or mutation API.
export async function runBridge(figma, job, observe, idleRequests, transport) {
  async function post(route, body) {
    const response = await fetch(job.url + '/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Creative-Figma': job.ticket },
      cache: 'no-store', body: JSON.stringify(body)
    })
    if (!response.ok) throw new Error('Bridge unavailable')
    const reply = await response.json()
    if (reply.proof !== job.proof) throw new Error('Unknown receiver')
    return reply
  }
  const pairing = job.command === 'pair'
  let notice
  try {
    function availableKey() {
      try { return figma.fileKey || null } catch { return null }
    }
    const key = availableKey()
    const root = figma.root
    const page = figma.currentPage
    function view() {
      const viewport = figma.viewport
      return JSON.stringify([figma.currentPage.id, figma.currentPage.selection.map(node => node.id),
        viewport.center.x, viewport.center.y, viewport.zoom])
    }
    const initial = view()
    function valid() {
      return (transport ? transport.valid() : figma.command === job.command) && figma.editorType === 'figma' &&
        figma.root.id === root.id && figma.root.name === job.target.title && key === availableKey() &&
        page.id === figma.currentPage.id && initial === view()
    }
    const pluginKey = !key ? 'unavailable' : !job.target.fileKey ? 'unverified' :
      key === job.target.fileKey ? 'matching' : 'mismatch'
    const claim = await post('claim', { context: valid(), pluginKey })
    if (!claim.accepted || !valid() || pluginKey === 'mismatch') return
    if (pairing && !transport) {
      notice = figma.notify('Creative Figma Bridge · ' + claim.code, { timeout: 60000 })
    }
    const limit = pairing && job.persistent ? job.maxReads : 4
    let receive
    for (let n = 0; n <= limit;) {
      const task = receive ? await receive() : await post('next', {})
      if (task.stop) {
        await post('stopped', {})
        return
      }
      if (!valid() || job.probe ||
          (!pairing && (!job.target.fileKey || (pluginKey !== 'matching' && job.desktopKey !== 'matching')))) {
        throw new Error('Invalid read context')
      }
      if (task.renew && job.persistent && n > 0) continue
      if (n >= limit) throw new Error('Read limit reached')
      if (notice) { notice.cancel(); notice = undefined }
      const result = await observe(figma, task.request)
      if (!valid()) throw new Error('Context lost')
      n++
      const ack = await post('result', { id: task.id, result })
      if (job.persistent && !receive) {
        receive = idleRequests(job, ack.continuation, () => {
          if (!valid()) throw Error('Context lost')
        })
      }
    }
  } catch {
    try { await post('blocked', {}) } catch { /* receiver already closed */ }
  } finally {
    if (!transport) figma.closePlugin()
  }
}
