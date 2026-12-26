// A destination reader accepts a page of top-level frames. An empty page
// has no draft export. Every existing frame participates in the precondition.
export async function inspectPromotion(figma, job, check, capture, observe, inspectDrafts, guard) {
  const spec = job.destination
  function destination() {
    check()
    const matches = figma.root.children.filter(p => spec.create ? p.name === spec.name : p.id === spec.id)
    if (spec.create && !matches.length) return null
    if (matches.length !== 1 || matches[0].name !== spec.name || matches[0].removed ||
        matches[0].id === job.basePageId || matches[0].id === job.request.pageId ||
        (job.picks && matches[0].id === figma.currentPage.id)) {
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
    if (!current || current.id !== page.id || current.children.length > 8) throw Error('invalid-destination')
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
  result.draft = frameIds.length
    ? await inspectDrafts(figma, { pageId: page.id, frameIds, basePageId: job.basePageId }, guard) : null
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
    if (!owner || owner.removed || owner.name !== job.page || owner.id === job.basePageId || owner.id === figma.currentPage.id ||
        (check?.tags ? check.tags.read(owner, 'creative-figma-operation') : owner.getPluginData('creative-figma-operation')) !== job.parentOperation) throw Error('wrong-draft')
    return job.picks.map(pick => {
      const frame = owner.children.find(n => n.id === pick.source)
      if (!frame || frame.removed || frame.type !== 'FRAME' || frame.locked || frame.visible === false ||
          frame.parent.id !== owner.id || (check?.tags ? check.tags.read(frame, 'creative-figma-promotion') : frame.getPluginData('creative-figma-promotion'))) throw Error('unsafe-target')
      return frame
    })
  }
  const before = await inspectPromotion(figma, job, check, capture, observe, inspectDrafts, () => {})
  if (spec.create && before.destination) throw Error('destination-exists')
  sources()
  const state = await snapshot()
  step('authorize')
  const baseline = { reference: state.reference, index: state.index, rounds: state.rounds, before }
  if (job.validationOnly === true) return baseline
  const permit = await post('authorize', baseline)
  step('recheck-baseline')
  function active() {
    check()
    if (permit.operation !== job.operation || !(Date.now() < permit.deadline)) throw Error('stale-baseline')
  }
  active()
  const guards = []
  let sourceGuard
  const current = await inspectPromotion(figma, job, check, capture, observe, inspectDrafts, (fn, kind) => {
    if (kind === 'source') sourceGuard = fn
    guards.push(fn)
  })
  if (JSON.stringify(before) !== JSON.stringify(current) ||
      JSON.stringify(state) !== JSON.stringify(await snapshot())) throw Error('stale-baseline')
  for (const verify of guards) verify()
  const originals = sources()
  active()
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
    sourceGuard()
    sources()
    if (page.removed || page.name !== spec.name || page.id === figma.currentPage.id || page.children.length ||
        (check?.tags ? check.tags.read(page, 'creative-figma-promotion') : page.getPluginData('creative-figma-promotion')) !== job.operation ||
        figma.root.children.filter(n => n.name === spec.name).length !== 1) throw Error('destination-changed')
  } else {
    page = figma.root.children.find(p => p.id === spec.id)
  }
  active()
  const copies = []
  // Figma may attach a clone to the original parent. Reparent immediately,
  // with no asynchronous work or user code in between.
  for (let i = 0; i < originals.length; i++) {
    const original = originals[i]
    const pick = job.picks[i]
    step('clone-frame')
    const copy = original.clone()
    page.appendChild(copy)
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
    copies.push({ source: original.id, copy: copy.id })
  }
  return { destination: { id: page.id, name: page.name }, copies }
}
