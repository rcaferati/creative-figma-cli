// This function is serialized as the complete entry point of a development
// build. No eval, inbound commands from the UI, file switching or mutations.
export async function runBridge(figma, job, observe, idleRequests, panel, transport) {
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
  const persistentDesktop = job.persistent && !transport
  let notice
  try {
    function availableKey() {
      try { return figma.fileKey || null } catch { return null }
    }
    const key = availableKey()
    const rootId = figma.root.id
    function view() {
      const viewport = figma.viewport
      return JSON.stringify([figma.currentPage.id, figma.currentPage.selection.map(node => node.id),
        viewport.center.x, viewport.center.y, viewport.zoom, persistentDesktop && viewport.bounds])
    }
    // Pin the view through pairing and the first read. Only an idle
    // persistent Desktop reader may release it. Identity stays pinned.
    let pinned = view()
    function valid() {
      return (transport ? transport.valid() : figma.command === job.command) && figma.editorType === 'figma' &&
        figma.root.id === rootId && figma.root.name === job.target.title && key === availableKey() &&
        (pinned === null || pinned === view())
    }
    const pluginKey = !key ? 'unavailable' : !job.target.fileKey ? 'unverified' :
      key === job.target.fileKey ? 'matching' : 'mismatch'
    const claim = await post('claim', { context: valid(), pluginKey })
    if (!claim.accepted || !valid() || pluginKey === 'mismatch') return
    if (pairing && !transport) {
      notice = figma.notify('Creative Figma Bridge · ' + claim.code, { timeout: 60000 })
    }
    const limit = job.persistent ? job.maxReads : 4
    let receive
    let display = () => {}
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
      if (pinned === null) pinned = view()
      if (notice) { notice.cancel(); notice = undefined }
      display('Reading')
      const result = await observe(figma, task.request)
      if (!valid()) throw new Error('Context lost')
      n++
      const ack = await post('result', { id: task.id, result })
      if (persistentDesktop) {
        if (!valid()) throw new Error('Context lost')
        pinned = null
      }
      if (job.persistent && !receive) {
        if (persistentDesktop && panel) display = panel(figma)
        receive = idleRequests(job, ack.continuation, () => {
          if (!valid()) throw Error('Context lost')
        }, display)
      }
      display('Idle')
    }
  } catch {
    try { await post('blocked', {}) } catch { /* receiver already closed */ }
  } finally {
    if (!transport) figma.closePlugin()
  }
}
