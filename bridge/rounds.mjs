// Serialized into the bridge. Never use plugin data to choose pages to load.
// A duplicate tag remains detectable even on a broken marker.
export function roundStamps(figma, check, roundBaseIds, onGuard, batches) {
  const stamps = []
  const id = value => typeof value === 'string' && value.length <= 512 && /^\d+:\d+$/.test(value)
  if (roundBaseIds !== undefined || batches?.length) {
    roundBaseIds = roundBaseIds ?? []
    if (!Array.isArray(roundBaseIds) || roundBaseIds.length > 10000 ||
        !roundBaseIds.every(id) || new Set(roundBaseIds).size !== roundBaseIds.length) throw Error('invalid-task')
    return withBases()
  }
  // Only the host's independently verified round receipts supply these IDs.
  // Load without selecting, then capture all roots and stamps in one pass.
  async function withBases() {
    const pages = new Map(figma.root.children.map(p => [p.id, p]))
    for (const target of new Set([...roundBaseIds, ...(batches ?? []).map(b => b.pageId)])) {
      const page = pages.get(target)
      if (!page || page.removed || page.type !== 'PAGE') throw Error('index-changed')
      if (page.id !== figma.currentPage.id) await page.loadAsync()
      check()
    }
    const state = snapshot()
    if (onGuard) {
      const baseline = JSON.stringify(state)
      onGuard(() => {
        if (JSON.stringify(snapshot()) !== baseline) throw Error('index-changed')
      })
    }
    return state
  }
  function snapshot() {
    let remaining = 10000
    const live = new Map(figma.root.children.map(p => [p.id, p]))
    const bases = roundBaseIds.map(target => {
      const page = live.get(target)
      if (!page || page.removed || page.type !== 'PAGE') throw Error('index-changed')
      const nodes = page.children
      if ((remaining -= nodes.length) < 0) throw Error('payload-too-large')
      const children = nodes.map(n => ({ id: n.id, name: n.name, type: n.type }))
      return { kind: 'children', target, children }
    })
    // Several operations can own distinct batches on one page. Only
    // inspect keys supplied from the bound host's verified receipts.
    for (const { pageId, operation } of batches ?? []) {
      const page = live.get(pageId)
      const value = key => check?.tags ? check.tags.read(page, key) : page.getPluginData?.(key)
      if (value('creative-figma-operation-' + operation) !== operation) continue
      const raw = value('creative-figma-completed-' + operation)
      if (!raw || raw.length > 100000) continue
      let marker
      try { marker = JSON.parse(raw) } catch { continue }
      if (marker?.operation !== operation || marker.pageId !== pageId || !Array.isArray(marker.members)) continue
      const members = new Set(marker.members)
      const order = page.children.filter(n => members.has(n.id)).map(n => n.id)
      if ((remaining -= order.length) < 0) throw Error('payload-too-large')
      bases.push({ kind:'batch', pageId, operation, marker, order })
    }
    return bases.concat(roundStamps(figma, check))
  }
  for (const page of figma.root.children) {
    if (!check?.tags && typeof page.getPluginData !== 'function') continue
    const promotion = (check?.tags ? check.tags.read(page, 'creative-figma-promotion') : page.getPluginData('creative-figma-promotion'))
    if (typeof promotion === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(promotion)) {
      stamps.push({ pageId: page.id, operation: promotion, promotion: true })
    }
    const operation = (check?.tags ? check.tags.read(page, 'creative-figma-operation') : page.getPluginData('creative-figma-operation'))
    if (typeof operation !== 'string' || !operation || operation.length > 36) continue
    const stamp = { pageId: page.id, operation }
    stamps.push(stamp)
    const raw = (check?.tags ? check.tags.read(page, 'creative-figma-completed') : page.getPluginData('creative-figma-completed'))
    if (typeof raw !== 'string' || !raw || raw.length > 100000) continue
    let marker
    try { marker = JSON.parse(raw) } catch { continue }
    if (!marker || marker.operation !== operation || marker.pageId !== page.id ||
        typeof marker.checkpoint !== 'string' || marker.checkpoint.length !== 36 ||
        !Array.isArray(marker.frameIds) || !marker.frameIds.length || marker.frameIds.length > 8 ||
        !marker.frameIds.every(id) || Object.keys(marker).length !== (marker.derivations ? 5 : 4)) continue
    const claims = marker.derivations
    if (claims) {
      if (!Array.isArray(claims) || !claims.length || claims.length > 128 ||
          !claims.every(c => c && Object.keys(c).length === 4 &&
            id(c.source) && id(c.copy) && id(c.parent) && id(c.frame))) continue
      stamp.derivations = claims
    }
    stamp.checkpoint = marker.checkpoint
    stamp.frameIds = marker.frameIds
  }
  if (onGuard) {
    const baseline = JSON.stringify(stamps)
    onGuard(() => {
      if (JSON.stringify(roundStamps(figma, check)) !== baseline) throw Error('index-changed')
    })
  }
  return stamps
}
