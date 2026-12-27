// A destination reader accepts a page of top-level frames. An empty page
// has no draft export. Every existing frame participates in the precondition.
export async function inspectPromotion(figma, job, check, capture, observe, inspectDrafts, guard) {
  const spec = job.destination
  function destination() {
    check()
    const matches = figma.root.children.filter(p => spec.create ? p.name === spec.name : p.id === spec.id)
    if (spec.create && !matches.length) return null
    if (matches.length !== 1 || matches[0].name !== spec.name || matches[0].removed ||
        (matches[0].id === job.basePageId && job.referenceId === null && !job.appendTo) || matches[0].id === job.request.pageId) {
      throw Error('invalid-destination')
    }
    return matches[0]
  }
  const source = await capture(figma, job, check, observe, inspectDrafts, fn => guard(fn, 'source'))
  const page = destination()
  if (!page) {
    guard(() => { if (destination()) throw Error('destination-exists') })
    return { source, destination: null }
  }
  if (page.id !== figma.currentPage.id) await page.loadAsync()
  function metadata() {
    const current = destination()
    if (!current || current.id !== page.id || current.children.length > (check.limits?.frames ?? 64)) throw Error('invalid-destination')
    const tags = current.children.map(n => {
      if (n.type !== 'FRAME' || n.removed || n.parent.id !== current.id) throw Error('invalid-destination')
      return { id: n.id, operation: (check?.tags ? check.tags.read(n, 'creative-figma-promotion') : n.getPluginData('creative-figma-promotion')) || '',
        source: (check?.tags ? check.tags.read(n, 'creative-figma-source') : n.getPluginData('creative-figma-source')) || '' }
    })
    return { id: current.id, name: current.name, stamp: (check?.tags ? check.tags.read(current, 'creative-figma-promotion') : current.getPluginData('creative-figma-promotion')) || '', tags }
  }
  const result = metadata()
  const baseline = JSON.stringify(result)
  const frameIds = result.tags.map(t => t.id)
  // Observe one entry at a time. Retain all guards through the last export,
  // including instance links and the page order, before accepting any entry.
  result.draft = frameIds.length ? { pageId: page.id, pageName: page.name, order: frameIds, frames: [] } : null
  let count = 0
  for (const id of frameIds) {
    const draft = await inspectDrafts(figma, { pageId: page.id, frameIds: [id], basePageId: job.basePageId, appendTo:page.id }, guard)
    const frame = draft.frames[0]
    if (draft.pageId !== page.id || draft.pageName !== result.name || draft.frames.length !== 1 ||
        frame?.id !== id || draft.order.length !== 1 || draft.order[0] !== id) throw Error('destination-changed')
    count += frame.layers.length
    if (count > (check.limits?.layers ?? 80000)) throw Error('payload-too-large')
    if (check.entry && frameIds.length > 1) {
      // Release each export after the host validates it. The native guards
      // still recheck every captured tree and component before a mutation.
      await check.entry({ pageId:page.id, index:result.draft.frames.length, total:frameIds.length, frame })
      result.draft.frames.push(id)
    } else result.draft.frames.push(frame)
  }
  guard(() => { if (JSON.stringify(metadata()) !== baseline) throw Error('destination-changed') })
  return { source, destination: result }
}

// The readback bundle includes this function, never the writer below.
export async function readPromotion(figma, job, check, inspectPromotion, capture, observe, inspectDrafts) {
  const guards = []
  const result = await inspectPromotion(figma, job, check, capture, observe, inspectDrafts, fn => guards.push(fn))
  check.afterRead = () => { for (const verify of guards) verify() }
  check.afterRead()
  check()
  return result
}

// An approved operation has exactly one fixed path. No recipe or arbitrary
// property setter is present. Do not switch pages, select nodes or call undo.
export async function promote(figma, job, snapshot, post, check, step, inspectPromotion, capture, observe, inspectDrafts) {
  step('capture-baseline')
  const spec = job.destination
  // Appending to a later round's pinned index would invalidate its proof.
  if (!spec.create && job.roundBaseIds?.includes(spec.id)) throw Error('invalid-destination')
  const owner = figma.root.children.find(n => n.id === job.request.pageId)
  function sources() {
    check()
    if (!owner || owner.removed || owner.name !== job.page || (job.appendTo ? owner.id !== job.appendTo : owner.id === job.basePageId) ||
        (check?.tags ? check.tags.read(owner, 'creative-figma-operation' + (job.appendTo ? '-' + job.parentOperation : '')) : owner.getPluginData('creative-figma-operation' + (job.appendTo ? '-' + job.parentOperation : ''))) !== job.parentOperation) throw Error('wrong-draft')
    return job.picks.map(pick => {
      const frame = owner.children.find(n => n.id === pick.source)
      if (!frame || frame.removed || frame.type !== 'FRAME' || frame.locked || frame.visible === false ||
          frame.parent.id !== owner.id || (check?.tags ? check.tags.read(frame, 'creative-figma-promotion') : frame.getPluginData('creative-figma-promotion'))) throw Error('unsafe-target')
      return frame
    })
  }
  // The earlier, read-only preflight has already checked the proposal.
  // Export again for the writer, before asking the host to start the clock.
  // Retain guards for every page, reference, draft and destination across
  // the host round trip. No export or page load precedes the first mutation
  // once this permit arrives.
  const guards = []
  let sourceGuard
  const before = await inspectPromotion(figma, job, check, capture, observe, inspectDrafts, (fn, kind) => {
    if (kind === 'source') sourceGuard = fn
    guards.push(fn)
  })
  if (spec.create && before.destination) throw Error('destination-exists')
  sources()
  const state = await snapshot(fn => guards.push(fn))
  for (const verify of guards) verify()
  step('authorize')
  const baseline = { ...state, before }
  if (job.validationOnly === true) return baseline
  const permit = await post('authorize', baseline)
  step('recheck-baseline')
  function active() {
    check()
    if (permit.operation !== job.operation || !Number.isFinite(permit.deadline)) throw Error('stale-baseline')
    if (Date.now() >= permit.deadline) throw Error('permit-expired')
  }
  // Creation consumes the start permit. A slow load cannot renew it or
  // authorize a second attempt. Subsequent steps share one execution clock.
  const finishBy = permit.finishBy ?? Date.now() + 180000
  function running() {
    check()
    if (!Number.isFinite(finishBy) || Date.now() >= finishBy) throw Error('bridge-timeout')
  }
  let originals
  try {
    active()
    // Instance bindings are the only pinned layer data read asynchronously.
    // Check them before the final uninterrupted structural pass.
    for (const verify of guards) if (verify.components) await verify.components()
    for (const verify of guards) verify()
    originals = sources()
    running()
    active()
  } catch (error) {
    // The only path allowed to return the unused permit. Never enclose
    // createPage, clone, placement or a later check in this handler.
    if (permit.operation === job.operation && permit.refusal) {
      try { await post('refuse', { operation: job.operation, refusal: permit.refusal }) } catch {}
    }
    throw error
  }
  let page
  if (spec.create) {
    step('create-page')
    page = figma.createPage()
    step('initialize-page')
    page.name = spec.name
    if (check.tags) check.tags.save(page, 'creative-figma-promotion', job.operation)
    else page.setPluginData('creative-figma-promotion', job.operation)
    step('load-page')
    await page.loadAsync()
    running()
    step('validate-destination')
    const expected = JSON.parse(JSON.stringify(state))
    expected.index.pages.push({ id: page.id, name: spec.name })
    expected.rounds.push({ pageId: page.id, operation: job.operation, promotion: true })
    if (JSON.stringify(await snapshot()) !== JSON.stringify(expected)) throw Error('stale-baseline')
    // Only the absent-page guard has been superseded by our stamped page.
    for (const layer of before.source.additional) {
      const tree = await observe(figma, { kind: 'layers', target: layer.target })
      if (JSON.stringify(layer) !== JSON.stringify(tree)) throw Error('draft-changed')
    }
    if (JSON.stringify(owner.children.map(n => n.id)) !== JSON.stringify(before.source.roots)) {
      throw Error('draft-changed')
    }
    if (sourceGuard.components) await sourceGuard.components()
    sourceGuard()
    sources()
    if (page.removed || page.name !== spec.name || (!check.documentResident && page.id === figma.currentPage.id) || page.children.length ||
        (check?.tags ? check.tags.read(page, 'creative-figma-promotion') : page.getPluginData('creative-figma-promotion')) !== job.operation ||
        figma.root.children.filter(n => n.name === spec.name).length !== 1) throw Error('destination-changed')
  } else {
    page = figma.root.children.find(p => p.id === spec.id)
  }
  const copies = []
  // The operator may be viewing either page. A native clone can start on
  // the source or active page. Never move an existing frame as the copy.
  const known = new Set()
  for (const parent of [owner, page, figma.currentPage]) {
    for (const child of parent.children) known.add(child.id)
  }
  for (let i = 0; i < originals.length; i++) {
    const original = originals[i]
    const pick = job.picks[i]
    step('clone-frame')
    if (!spec.create && i === 0) active()
    running()
    const copy = original.clone()
    if (!copy || copy.removed || copy.type !== 'FRAME' || !copy.id || known.has(copy.id) ||
        (copy.parent && copy.parent.id !== owner.id && copy.parent.id !== figma.currentPage.id)) {
      throw Error('placement-uncertain')
    }
    // No yield between cloning and final placement. A partial result needs
    // independent observation, never a second clone or a selection reset.
    page.appendChild(copy)
    known.add(copy.id)
    step('place-copy')
    if (check.tags) check.tags.save(copy, 'creative-figma-promotion', job.operation)
    else copy.setPluginData('creative-figma-promotion', job.operation)
    if (check.tags) check.tags.save(copy, 'creative-figma-source', original.id)
    else copy.setPluginData('creative-figma-source', original.id)
    if (copy.name !== original.name) copy.name = original.name
    copy.x = pick.x
    copy.y = pick.y
    if (copy.id === original.id || copy.parent.id !== page.id || original.parent.id !== owner.id ||
        copy.x !== pick.x || copy.y !== pick.y) throw Error('placement-failed')
    check()
    copies.push({ source: original.id, copy: copy.id })
  }
  sourceGuard()
  return { destination: { id: page.id, name: page.name }, copies }
}
