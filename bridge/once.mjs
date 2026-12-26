// This entry point receives a single fixed task at staging time. The server
// cannot supply JS. Independent inspection is staged without any writer code.
export async function oneShot(figma, job, observe, task, reasons, roundStamps, transfer, transport) {
  // Only this bundle's fixed code sets the diagnostic step. The observer
  // receives no drawing source and the recipe never receives this callback.
  let stage = 'context'
  function step(name) { stage = name }
  const post = (path, data) => transfer(path, data, send)
  async function send(path, body) {
    const r = await fetch(job.url + '/' + path, {
      method: 'POST', cache: 'no-store', body,
      headers: { 'Content-Type': 'application/json', 'X-Creative-Figma': job.ticket }
    })
    if (!r.ok) throw Error('refused')
    const reply = await r.json()
    if (reply.proof !== job.proof) throw Error('unknown-host')
    return reply
  }
  let notice
  try {
    const key = () => { try { return figma.fileKey || '' } catch { return '' } }
    function view() {
      const v = figma.viewport
      return JSON.stringify([key(), figma.root.id, figma.currentPage.id,
        figma.currentPage.selection.map(node => node.id), v.center, v.zoom, v.bounds])
    }
    const initial = view()
    function check() {
      if (figma.editorType !== 'figma' || (transport ? !transport.valid() : figma.command !== 'pair') ||
          figma.root.name !== job.title || view() !== initial) throw Error('context-changed')
    }
    async function snapshot(onGuard) {
      check()
      const request = job.sourceIds ? { kind: 'sources', targets: job.sourceIds }
        : { kind: 'layers', target: job.referenceId }
      if (job.derive) request.native = true
      // Loading another page may yield to an edit of an earlier capture.
      const guards = []
      const pin = fn => guards.push(fn)
      const laterLoad = onGuard || job.roundBaseIds || job.basePageId !== figma.currentPage.id
      const reference = job.referenceId === null ? null : await observe(figma, request, undefined, laterLoad && pin)
      check()
      const index = await observe(figma, { kind: 'index', basePageId: job.basePageId }, undefined, (onGuard || job.roundBaseIds) && pin)
      check()
      const rounds = await roundStamps(figma, check, job.roundBaseIds, onGuard)
      check()
      for (const guard of guards) guard()
      if (onGuard) for (const guard of guards) onGuard(guard)
      if (check.afterRead) {
        check.afterRead()
        delete check.afterRead
      }
      return { reference, index, rounds }
    }
    if (transport) {
      check.tags = transport.tags
      check.fonts = transport.fonts
      check.fontFailure = transport.fontFailure
    }
    check()
    step('claim')
    const claim = await post('claim', {})
    step('pair')
    check()
    if (!transport) notice = figma.notify('Creative Figma Bridge · ' + claim.code, { timeout: 60000 })
    const bound = await post('bind', {})
    if (bound.accept !== true) return
    if (notice) notice.cancel()
    notice = null
    check()
    step('observe')
    if (job.preflight === true) {
      // Capture and validate without a permit channel. No recipe, setter or
      // clone is invoked. Re-enter the ordinary writer only for a fresh
      // capture on the same bound view after the operator answers.
      const deny = () => { throw Error('invalid-task') }
      const baseline = await task(figma, { ...job, validationOnly: true }, snapshot, deny, check, step)
      check()
      const ready = await post('preflight', baseline)
      if (ready.verified !== true) throw Error('stale-baseline')
      for (let poll = 1; ; poll++) {
        check()
        const reply = await post('decision', { poll })
        check()
        if (reply.recheck === true) break
        if (reply.wait !== true) throw Error('stale-baseline')
      }
    }
    const result = await task(figma, job, snapshot, post, check, step)
    step('capture-result')
    const state = await snapshot()
    check()
    step('confirm')
    const completion = { result, state }
    if (job.edit || job.picks) {
      const v = figma.viewport
      completion.view = { page: figma.currentPage.id, selection: figma.currentPage.selection.map(n => n.id),
        center: v.center, zoom: v.zoom, bounds: v.bounds }
    }
    if (transport && job.preflight && !job.edit) {
      await post('checkpoint', completion)
      check()
    }
    await post('complete', completion)
  } catch (e) {
    // Only fixed diagnostic categories can leave the editor on an error.
    let reason = 'plugin-task-failed'
    try {
      const message = e && e.message
      if (reasons.includes(message)) reason = message
    } catch {}
    if (transport && e?.message === 'missing-poster-font') reason = 'browser-font-unavailable'
    try { await post('blocked', { reason, stage }) } catch {}
  } finally {
    if (notice) notice.cancel()
    if (!transport) figma.closePlugin()
  }
}

// Trusted recipes retain native drawing capabilities. A dedicated page and a
// factory facade constrain ordinary effects. Neither is a hostile-code sandbox.
export async function draw(figma, job, snapshot, post, check, step, recipe, makeDerivation) {
  step('capture-baseline')
  // Factories can briefly append to whichever page the user is viewing.
  // Preserve the root list of each such page by ID, even after navigation.
  const documentResident = check.documentResident === true
  const touched = new Map()
  function roots(current) {
    check()
    if (current.removed) throw Error('index-changed')
    const nodes = current.children
    if (nodes.length > 10000) throw Error('payload-too-large')
    return nodes.map(node => [node.id, node.type, node.name])
  }
  function protect(current) {
    if (!touched.has(current.id)) {
      const entries = roots(current)
      touched.set(current.id, { current, stamp: JSON.stringify(entries), ids: new Set(entries.map(row => row[0])) })
    }
    return touched.get(current.id)
  }
  if (figma.currentPage.id !== job.basePageId) protect(figma.currentPage)
  function checkRoots() {
    check()
    for (const { current, stamp } of touched.values()) {
      if (JSON.stringify(roots(current)) !== stamp) throw Error('index-changed')
    }
  }
  const guards = []
  const before = await snapshot(fn => guards.push(fn))
  for (const guard of guards) guard()
  checkRoots()
  if (before.index.pages.some(p => p.name === job.page)) throw Error('destination-exists')
  step('authorize')
  if (job.validationOnly === true) return before
  const permit = await post('authorize', before)
  step('recheck-baseline')
  function active() {
    check()
    if (permit.operation !== job.operation || !Number.isFinite(permit.deadline)) throw Error('stale-baseline')
    if (Date.now() >= permit.deadline) throw Error('permit-expired')
  }
  try {
    active()
    for (const guard of guards) if (guard.components) await guard.components()
    try { for (const guard of guards) guard() } catch { throw Error('stale-baseline') }
    checkRoots()
    active()
  } catch (error) {
    // No creation or recipe call may ever be inside this handler.
    if (permit.operation === job.operation && permit.refusal) {
      try { await post('refuse', { operation: job.operation, refusal: permit.refusal }) } catch {}
    }
    throw error
  }
  step('create-page')
  const page = figma.createPage()
  step('initialize-page')
  page.name = job.page
  if (check.tags) check.tags.save(page, 'creative-figma-operation', job.operation)
  else page.setPluginData('creative-figma-operation', job.operation)
  step('load-page')
  await page.loadAsync()
  function currentDraft() {
    check()
    if (page.removed || page.name !== job.page || (!documentResident && page.id === figma.currentPage.id) ||
        (check?.tags ? check.tags.read(page, 'creative-figma-operation') : page.getPluginData('creative-figma-operation')) !== job.operation) throw Error('wrong-draft')
    if (documentResident && figma.currentPage.id !== page.id) protect(figma.currentPage)
  }
  currentDraft()
  // Figma first attaches many factories to the active page. Reparent each
  // handle synchronously, before returning it to recipe code or yielding.
  const tools = Object.create(null)
  // Ordered IDs, never the host's evidence or mutable handles to the sources.
  Object.defineProperty(tools, 'sourceIds', {
    value: Object.freeze(job.sourceIds ? job.sourceIds.slice() : job.referenceId ? [job.referenceId] : [])
  })
  const owned = new Set()
  function create(make) {
    currentDraft()
    const active = figma.currentPage
    const original = documentResident && active.id !== page.id ? touched.get(active.id) : null
    const node = make()
    if (!node || node.removed || (original && original.ids.has(node.id)) ||
        (documentResident && node.parent && node.parent.id !== active.id && node.parent.id !== page.id)) {
      throw Error('placement-uncertain')
    }
    page.appendChild(node)
    if (node.parent.id !== page.id) throw Error('placement-failed')
    owned.add(node)
    return node
  }
  for (const name of ['createFrame', 'createComponent', 'createRectangle', 'createEllipse',
    'createPolygon', 'createStar', 'createLine', 'createText', 'createVector', 'createSection',
    'createNodeFromSvg', 'createSlice', 'createTransformGroup']) {
    if (typeof figma[name] !== 'function') continue
    Object.defineProperty(tools, name, { value: function (...args) {
      return create(() => figma[name](...args))
    } })
  }
  // Expose native design methods and data. Keep pre-existing nodes behind
  // a read-only view to catch accidental edits. Only new instances are live.
  const refs = new Map()
  const derivation = job.derive ? makeDerivation(figma, page, before, currentDraft, owned, refs) : null
  if (derivation) Object.defineProperty(tools, 'cloneIn', { value: derivation.cloneIn })
  function reference(node) {
    if (!node || owned.has(node)) return node
    if (refs.has(node.id)) return refs.get(node.id)
    const ref = new Proxy({}, {
      get(_, key) {
        if (key === 'parent') return reference(node.parent)
        if (key === 'children') return (node.children || []).map(reference)
        if (key === 'createInstance' && node.type === 'COMPONENT') return () => {
          return create(() => node.createInstance())
        }
        const value = node[key]
        if (typeof value === 'function') return undefined
        return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value
      },
      set() { throw Error('protected-reference') }
    })
    refs.set(node.id, ref)
    return ref
  }
  tools.getNodeByIdAsync = async id => {
    const node = await figma.getNodeByIdAsync(id)
    currentDraft()
    return reference(node)
  }
  tools.mixed = figma.mixed
  for (const name of ['loadFontAsync', 'listAvailableFontsAsync', 'createImage', 'getImageByHash',
    'base64Decode', 'base64Encode', 'util']) {
    tools[name] = typeof figma[name] === 'function' ? (...args) => figma[name](...args) : figma[name]
  }
  if (job.browser && typeof tools.loadFontAsync === 'function') {
    const load = tools.loadFontAsync
    tools.loadFontAsync = async font => {
      try { return await load(font) } catch { throw check.fontFailure(font) }
    }
  }
  for (const name of ['group', 'union', 'subtract', 'intersect', 'exclude', 'flatten', 'combineAsVariants']) {
    if (typeof figma[name] !== 'function') continue
    tools[name] = (nodes, parent, ...args) => {
      currentDraft()
      if ((parent !== page && !owned.has(parent)) || nodes.some(n => !owned.has(n))) throw Error('wrong-draft')
      const result = figma[name](nodes, parent, ...args)
      owned.add(result)
      return result
    }
  }
  step('run-recipe')
  checkRoots()
  const frames = await recipe(tools, page, job.options, currentDraft)
  step('validate-draft')
  checkRoots()
  currentDraft()
  for (const node of owned) {
    if (node.removed) continue
    let parent = node.parent
    while (parent && parent.type !== 'PAGE') parent = parent.parent
    if (!parent || parent.id !== page.id) throw Error('placement-failed')
  }
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > 8 ||
      frames.some(f => !owned.has(f) || f.removed || f.type !== 'FRAME' || f.parent.id !== page.id)) {
    throw Error('invalid-draft-frames')
  }
  const ids = frames.map(f => f.id)
  if (new Set(ids).size !== ids.length) throw Error('invalid-draft-frames')
  const order = page.children.filter(n => n.type === 'FRAME').map(n => n.id)
  const expected = job.options.reverse ? ids.slice().reverse() : ids
  if (JSON.stringify(order) !== JSON.stringify(expected)) throw Error('invalid-order')
  if (derivation && page.children.length !== ids.length) throw Error('invalid-draft-frames')
  const marker = { operation: job.operation, checkpoint: permit.checkpoint, pageId: page.id, frameIds: ids }
  const result = { pageId: page.id, frameIds: ids, order }
  if (derivation) marker.derivations = result.derivations = derivation.finish(frames)
  step('finalizing-draft')
  // The operation tag alone also exists on half-drawn pages. Only mark a
  // finished recipe after the ownership, membership and stacking checks.
  // This correlation ID grants no authority and is never a pairing code.
  const completed = JSON.stringify(marker)
  if (completed.length > 100000) throw Error('payload-too-large')
  if (check.tags) check.tags.save(page, 'creative-figma-completed', completed)
  else page.setPluginData('creative-figma-completed', completed)
  return result
}

export async function inspect(figma, job, snapshot, post, check, inspectDrafts) {
  check()
  const { basePageId } = job
  if (job.request.discover === true) {
    // Include both collisions on name and duplicates of the operation tag.
    // A copied or renamed page must never be chosen by position.
    const tag = 'creative-figma-operation'
    const key = 'creative-figma-completed'
    const candidates = () => figma.root.children.filter(p =>
      p.name === job.page || (check?.tags ? check.tags.read(p, tag) : p.getPluginData(tag)) === job.operation)
    const matches = candidates()
    if (!matches.length) return { missing: true }
    if (matches.length !== 1) throw Error('draft-ambiguous')
    const page = matches[0]
    if (page.name !== job.page || (check?.tags ? check.tags.read(page, tag) : page.getPluginData(tag)) !== job.operation ||
        page.id === basePageId) throw Error('wrong-draft')
    const raw = (check?.tags ? check.tags.read(page, key) : page.getPluginData(key))
    if (!raw) throw Error('draft-checkpoint-missing')
    let marker
    try { marker = JSON.parse(raw) } catch { throw Error('draft-checkpoint-invalid') }
    if (!marker || marker.pageId !== page.id || marker.operation !== job.operation ||
        !marker.checkpoint || marker.checkpoint !== job.request.checkpoint ||
        !Array.isArray(marker.frameIds) || !marker.frameIds.length || marker.frameIds.length > 8 ||
        !marker.frameIds.every(id => typeof id === 'string' && /^\d+:\d+$/.test(id)) ||
        new Set(marker.frameIds).size !== marker.frameIds.length) throw Error('draft-checkpoint-invalid')
    if (page.id !== figma.currentPage.id) await page.loadAsync()
    const request = { pageId: page.id, frameIds: marker.frameIds, basePageId }
    const order = job.request.reverse ? marker.frameIds.slice().reverse() : marker.frameIds
    function unchanged() {
      check()
      const found = candidates()
      if (found.length !== 1 || found[0].id !== page.id || page.removed || page.name !== job.page ||
          (check?.tags ? check.tags.read(page, tag) : page.getPluginData(tag)) !== job.operation || (check?.tags ? check.tags.read(page, key) : page.getPluginData(key)) !== raw ||
          (job.derive && page.children.length !== marker.frameIds.length) ||
          JSON.stringify(page.children.filter(n => n.type === 'FRAME').map(n => n.id)) !== JSON.stringify(order)) {
        throw Error('draft-changed')
      }
    }
    unchanged()
    const draft = await inspectDrafts(figma, request, verify => {
      check.afterRead = () => { unchanged(); verify() }
    })
    unchanged()
    const found = { pageId: page.id, frameIds: marker.frameIds, checkpoint: marker.checkpoint, order, draft }
    if (job.derive) found.derivations = marker.derivations
    return found
  }
  function ownedPage() {
    const page = figma.root.children.find(n => n.id === job.request.pageId)
    if (!page || page.removed || page.id === basePageId || page.name !== job.page ||
        (check?.tags ? check.tags.read(page, 'creative-figma-operation') : page.getPluginData('creative-figma-operation')) !== job.operation) {
      throw Error('wrong-draft')
    }
    return page
  }
  const page = ownedPage()
  const raw = job.derive && (check?.tags ? check.tags.read(page, 'creative-figma-completed') : page.getPluginData('creative-figma-completed'))
  const result = await inspectDrafts(figma, { ...job.request, basePageId }, verify => {
    // The final reference and page-index loads may yield after PNG export.
    check.afterRead = () => {
      const current = ownedPage()
      if (job.derive && (current.children.length !== job.request.frameIds.length ||
          (check.tags ? check.tags.read(current, 'creative-figma-completed') :
            current.getPluginData('creative-figma-completed')) !== raw)) throw Error('draft-checkpoint-invalid')
      verify()
    }
  })
  check()
  ownedPage()
  if (!job.derive) return result
  let marker
  try { marker = JSON.parse(raw) } catch { throw Error('draft-checkpoint-invalid') }
  if (!marker || marker.pageId !== page.id || marker.operation !== job.operation ||
      page.children.length !== job.request.frameIds.length ||
      JSON.stringify(marker.frameIds) !== JSON.stringify(job.request.frameIds) ||
      (check?.tags ? check.tags.read(page, 'creative-figma-completed') : page.getPluginData('creative-figma-completed')) !== raw) throw Error('draft-checkpoint-invalid')
  return { draft: result, checkpoint: marker.checkpoint, derivations: marker.derivations }
}
