// This entry point receives a single fixed task at staging time. The server
// cannot supply JS. Independent inspection is staged without any writer code.
export async function oneShot(figma, job, observe, task, reasons, roundStamps, transfer, appendEvidence, referenceImages, transport) {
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
    function view(fileKey = key()) {
      const v = figma.viewport
      return JSON.stringify([fileKey, figma.root.id, figma.currentPage.id,
        figma.currentPage.selection.map(node => node.id), v.center, v.zoom, v.bounds])
    }
    const originalKey = key()
    const initial = view(originalKey)
    function check() {
      if (figma.editorType !== 'figma' || (transport ? !transport.valid() : figma.command !== 'pair') ||
          figma.root.name !== job.title || view() !== initial) throw Error('context-changed')
    }
    transfer.monitor(check, post)
    let previous
    async function snapshot(onGuard, deferToDraw) {
      check()
      const request = job.sourceIds ? { kind: 'sources', targets: job.sourceIds }
        : { kind: 'layers', target: job.referenceId }
      if (job.derive) request.native = true
      // Loading another page may yield to an edit of an earlier capture.
      const guards = []
      const pin = fn => guards.push(fn)
      const laterLoad = !job.parentOperation || onGuard || job.roundBatches || job.roundBaseIds || job.basePageId !== figma.currentPage.id
      const reference = job.referenceId === null ? null : await observe(figma, request, undefined, laterLoad && pin)
      check()
      const index = await observe(figma, { kind: 'index', basePageId: job.basePageId }, undefined, (onGuard || job.roundBaseIds || job.roundBatches) && pin)
      check()
      const append = job.appendTo && await appendEvidence(figma, job, observe, check, pin, !onGuard && previous)
      if (onGuard && job.options && append) previous = append
      const images = reference && !job.parentOperation
        ? await referenceImages(figma, reference, job.derive, observe, check, pin) : undefined
      const rounds = await roundStamps(figma, check, job.roundBaseIds, onGuard, job.roundBatches)
      check()
      if (!deferToDraw) for (const guard of guards) guard()
      if (onGuard) for (const guard of guards) onGuard(guard)
      if (check.afterRead) {
        check.afterRead()
        delete check.afterRead
      }
      return { reference, ...(images && { referenceImages:images }), index, rounds, ...(append && { append }) }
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
    const pluginKey = transfer.keySignal(claim, originalKey)
    if (!transport && pluginKey !== 'mismatch') notice = figma.notify('Creative Figma Bridge · ' + claim.code, { timeout: 60000 })
    const bound = await post('bind', { pluginKey })
    if (pluginKey === 'mismatch' || bound.accept !== true) return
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
    if (transport && job.preflight && !job.edit) {
      check()
      await post('checkpoint', { result })
      check()
    }
    if (job.preflight && (!transport || job.edit)) await post('captured', {})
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
  if (figma.currentPage.id !== job.basePageId && figma.currentPage.id !== job.appendTo) protect(figma.currentPage)
  function checkRoots() {
    check()
    for (const { current, stamp } of touched.values()) {
      if (JSON.stringify(roots(current)) !== stamp) throw Error('index-changed')
    }
  }
  const guards = []
  // Run the capture guards once after the last await, then again when the
  // permit arrives. Observers still validate inside snapshot itself.
  const before = await snapshot(fn => guards.push(fn), true)
  for (const guard of guards) guard()
  checkRoots()
  const existing = job.appendTo && figma.root.children.find(p => p.id === job.appendTo)
  const suffix = job.appendTo ? '-' + job.operation : ''
  const operationKey = 'creative-figma-operation' + suffix
  const completionKey = 'creative-figma-completed' + suffix
  if (job.appendTo) {
    if (!existing || existing.name !== job.page || !before.append ||
        (check.tags ? check.tags.read(existing, operationKey) : existing.getPluginData(operationKey))) throw Error('invalid-destination')
  } else if (before.index.pages.some(p => p.name === job.page)) throw Error('destination-exists')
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
  const finishBy = permit.finishBy ?? Date.now() + 180000
  if (!Number.isFinite(finishBy) || Date.now() >= finishBy) throw Error('bridge-timeout')
  const protectedIds = new Set(before.append?.roots.map(root => root.id))
  let target = existing
  if (!target) {
    step('create-page')
    target = figma.createPage()
    step('initialize-page')
    target.name = job.page
  }
  if (check.tags) check.tags.save(target, operationKey, job.operation)
  else target.setPluginData(operationKey, job.operation)
  if (!existing) {
    step('load-page')
    await target.loadAsync()
  }
  // Expose a recipe-local root list and local insertion indices. The host
  // checks the full pre-existing trees independently after the write.
  const page = !existing ? target : Object.freeze({
    id: target.id, name: target.name, type: 'PAGE',
    get children() { return target.children.filter(n => !protectedIds.has(n.id)) },
    appendChild(node) {
      if (protectedIds.has(node.id)) throw Error('protected-reference')
      target.appendChild(node)
    },
    insertChild(index, node) {
      if (!Number.isSafeInteger(index) || index < 0 || index > this.children.length || protectedIds.has(node.id)) throw Error('wrong-draft')
      target.insertChild(protectedIds.size + index, node)
    }
  })
  function currentDraft() {
    check()
    if (Date.now() >= finishBy) throw Error('bridge-timeout')
    if (target.removed || target.name !== job.page || (!existing && !documentResident && target.id === figma.currentPage.id) ||
        (check.tags ? check.tags.read(target, operationKey) : target.getPluginData(operationKey)) !== job.operation) throw Error('wrong-draft')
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
      if (existing && parent === page && args.length && Number.isInteger(args[0])) args[0] += protectedIds.size
      const result = figma[name](nodes, parent === page ? target : parent, ...args)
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
  if (existing) {
    const previous = target.children.slice(0, protectedIds.size)
    if (previous.length !== protectedIds.size || previous.some((n, i) => n.id !== before.append.roots[i].id)) throw Error('destination-changed')
    // Keep deliberate placements and relative offsets. If a recipe starts
    // over existing artwork, move only its new batch to clear space.
    const box = n => n.absoluteRenderBounds || n.absoluteBoundingBox || n
    const prior = previous.map(box)
    const added = page.children
    if (added.some(n => !owned.has(n) || !['FRAME','COMPONENT','COMPONENT_SET'].includes(n.type))) throw Error('invalid-draft-frames')
    const fresh = added.map(box)
    const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width &&
      a.y < b.y + b.height && b.y < a.y + a.height
    if (fresh.some(a => prior.some(b => overlap(a, b)))) {
      const dx = Math.ceil(Math.max(...prior.map(n => n.x + n.width)) + 80 - Math.min(...fresh.map(n => n.x)))
      if (!Number.isFinite(dx)) throw Error('placement-uncertain')
      for (const frame of added) frame.x += dx
      if (added.some(n => prior.some(b => overlap(box(n), b)))) throw Error('placement-failed')
    }
  }
  if (derivation && page.children.length !== ids.length) throw Error('invalid-draft-frames')
  const marker = { operation: job.operation, checkpoint: permit.checkpoint, pageId: page.id, frameIds: ids }
  const result = { pageId: page.id, frameIds: ids, order }
  if (existing) marker.members = result.members = page.children.map(n => n.id)
  if (derivation) marker.derivations = result.derivations = derivation.finish(frames)
  step('finalizing-draft')
  // The operation tag alone also exists on half-drawn pages. Only mark a
  // finished recipe after the ownership, membership and stacking checks.
  // This correlation ID grants no authority and is never a pairing code.
  const completed = JSON.stringify(marker)
  if (completed.length > 100000) throw Error('payload-too-large')
  if (check.tags) check.tags.save(target, completionKey, completed)
  else target.setPluginData(completionKey, completed)
  return result
}

export async function inspect(figma, job, snapshot, post, check, inspectDrafts) {
  check()
  const { basePageId } = job
  function originals(page) {
    const children = page.children
    if (!job.additions?.length) return children
    const appended = new Set()
    for (const { operation, checkpoint, members } of job.additions) {
      const key = 'creative-figma-completed-' + operation
      const raw = check.tags ? check.tags.read(page, key) : page.getPluginData(key)
      const marker = raw && JSON.parse(raw)
      if (!marker || marker.pageId !== page.id || marker.operation !== operation || marker.checkpoint !== checkpoint ||
          JSON.stringify(marker.members) !== JSON.stringify(members) ||
          JSON.stringify(children.filter(n => members.includes(n.id)).map(n => n.id)) !== JSON.stringify(members)) throw Error('draft-changed')
      for (const id of members) appended.add(id)
    }
    return children.filter(n => !appended.has(n.id))
  }
  if (job.request.observedFrame) {
    if (!check.tags || !job.appendTo || !job.derive || job.parentOperation) throw Error('invalid-task')
    return inspectDrafts(figma, { basePageId, pageId:job.appendTo, appendTo:job.appendTo,
      frameIds:[job.request.observedFrame] }, verify => { check.afterRead = verify })
  }
  if (job.request.discover === true) {
    // Include both collisions on name and duplicates of the operation tag.
    // A copied or renamed page must never be chosen by position.
    const suffix = job.appendTo ? '-' + job.operation : ''
    const tag = 'creative-figma-operation' + suffix
    const key = 'creative-figma-completed' + suffix
    const candidates = () => figma.root.children.filter(p =>
      (!job.appendTo && p.name === job.page) || (check?.tags ? check.tags.read(p, tag) : p.getPluginData(tag)) === job.operation)
    const matches = candidates()
    if (!matches.length) return { missing: true }
    if (matches.length !== 1) throw Error('draft-ambiguous')
    const page = matches[0]
    if (page.name !== job.page || (check?.tags ? check.tags.read(page, tag) : page.getPluginData(tag)) !== job.operation ||
        (job.appendTo ? page.id !== job.appendTo : page.id === basePageId)) throw Error('wrong-draft')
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
    const request = { pageId: page.id, frameIds: marker.frameIds, basePageId, ...(job.appendTo && { appendTo:job.appendTo }) }
    const order = job.request.reverse ? marker.frameIds.slice().reverse() : marker.frameIds
    function unchanged() {
      check()
      const found = candidates()
      if (found.length !== 1 || found[0].id !== page.id || page.removed || page.name !== job.page ||
          (check?.tags ? check.tags.read(page, tag) : page.getPluginData(tag)) !== job.operation || (check?.tags ? check.tags.read(page, key) : page.getPluginData(key)) !== raw ||
          (job.derive && !job.appendTo && originals(page).length !== marker.frameIds.length) ||
          JSON.stringify(originals(page).filter(n => n.type === 'FRAME' && (!job.appendTo || order.includes(n.id))).map(n => n.id)) !== JSON.stringify(order)) {
        throw Error('draft-changed')
      }
    }
    unchanged()
    const draft = await inspectDrafts(figma, request, verify => {
      check.afterRead = () => { unchanged(); verify() }
    })
    unchanged()
    const found = { pageId: page.id, frameIds: marker.frameIds, checkpoint: marker.checkpoint, order, draft }
    if (job.appendTo) found.members = marker.members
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
      if (job.derive && (originals(current).length !== job.request.frameIds.length ||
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
      originals(page).length !== job.request.frameIds.length ||
      JSON.stringify(marker.frameIds) !== JSON.stringify(job.request.frameIds) ||
      (check?.tags ? check.tags.read(page, 'creative-figma-completed') : page.getPluginData('creative-figma-completed')) !== raw) throw Error('draft-checkpoint-invalid')
  return { draft: result, checkpoint: marker.checkpoint, derivations: marker.derivations }
}

// Serialized into both readers and writers. A page can host many independent
// batches. Never rely on its name, its selection or its original owner's tag.
export async function appendEvidence(figma, job, observe, check, pin, previous) {
  const page = figma.root.children.find(p => p.id === job.appendTo)
  if (!page || page.removed || page.name !== job.page) throw Error('invalid-destination')
  if (page.id !== figma.currentPage.id) await page.loadAsync()
  check()
  const entries = () => page.children.map(n => ({ id:n.id, name:n.name, type:n.type }))
  const roots = entries()
  const baseline = JSON.stringify(roots)
  pin(() => {
    if (page.removed || page.name !== job.page || JSON.stringify(entries()) !== baseline) throw Error('destination-changed')
  })
  const operation = job.parentOperation ?? job.operation
  const key = 'creative-figma-completed-' + operation
  const read = () => check.tags ? check.tags.read(page, key) : page.getPluginData(key)
  const tag = read()
  const marker = tag && JSON.parse(tag)
  pin(() => { if (read() !== tag) throw Error('draft-changed') })
  if (job.parentOperation) {
    if (!marker || marker.operation !== operation || marker.pageId !== job.appendTo ||
        JSON.stringify(marker.frameIds) !== JSON.stringify(job.request.frameIds)) throw Error('wrong-draft')
    return { marker }
  }
  const added = new Set(marker ? marker.members : job.request?.observedFrame ? [job.request.observedFrame] : [])
  const trees = [], images = []
  // Include an independent scale-one witness only for roots with eligible
  // paint. Never drop a tree, even if the optional render budget runs out.
  const children = new Map(page.children.map(n => [n.id, n]))
  let budget = 24 * 1024 * 1024
  for (const root of roots) {
    if (added.has(root.id)) continue
    const node = children.get(root.id)
    const tree = await observe(figma, { kind:'layers', target:root.id }, undefined, pin, undefined, { page, node })
    check()
    // Only the final capture in this one writer can reuse the permit's
    // snapshot. Re-read and guard EVERY tree. An observer always starts cold.
    const i = trees.length
    if (previous && previous.roots[i]?.id === root.id &&
        JSON.stringify(tree) === JSON.stringify(previous.trees[i])) {
      trees.push({ unchanged:root.id })
      images.push(null)
      if (check.progress) await check.progress('append', trees.length, roots.length - added.size)
      continue
    }
    trees.push(tree)
    let png = null
    if (budget > 0 && typeof node?.exportAsync === 'function' &&
        tree.layers.some(n => ['VECTOR','ELLIPSE','RECTANGLE'].includes(n.type) && n.absoluteRenderBounds)) {
      let bytes
      try {
        bytes = await node.exportAsync({ format:'PNG', constraint:{ type:'SCALE', value:1 }, useAbsoluteBounds:true })
      } catch { /* Non-exportable siblings retain exact comparison. */ }
      check()
      if (bytes?.length && bytes.length <= Math.min(budget, 12 * 1024 * 1024)) {
        png = figma.base64Encode(bytes)
        budget -= bytes.length
      }
    }
    images.push(png)
    if (check.progress) await check.progress('append', trees.length, roots.length - added.size)
  }
  return { roots, trees, marker, images }
}

// Optional scale-one witnesses for later measurements. Keep one bounded
// budget across the source set. Missing exports retain strict tree equality.
export async function referenceImages(figma, reference, native, observe, check, pin) {
  const trees = reference.kind === 'sources' ? reference.sources : [reference]
  const images = []
  let remaining = 24 * 1024 * 1024
  for (const { target, layers } of trees) {
    let png = null
    if (remaining && layers.some(n => n.absoluteRenderBounds && ['RECTANGLE','ELLIPSE','VECTOR'].includes(n.type))) {
      let rendered
      try {
        const request = { kind:'render', target }
        if (native) request.native = true
        rendered = await observe(figma, request, undefined, pin)
      } catch { /* A missing image cannot explain a changed tree. */ }
      check()
      if (rendered && JSON.stringify(rendered.layers) !== JSON.stringify(layers)) throw Error('reference-changed')
      if (rendered?.png && rendered.png.length <= Math.min(remaining, 16 * 1024 * 1024)) {
        png = rendered.png
        remaining -= png.length
      }
    }
    images.push(png)
  }
  if (images.some(Boolean)) return images
}
