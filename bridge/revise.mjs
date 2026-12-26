// These functions are serialized separately. The observer gets only capture,
// never the proposed value, writer, permission request or recipe.
export async function capture(figma, job, check, observe, inspectDrafts, onGuard) {
  const page = figma.root.children.find(p => p.id === job.request.pageId)
  const { basePageId } = job
  const v = figma.viewport
  const view = JSON.parse(JSON.stringify({ page: figma.currentPage.id,
    selection: figma.currentPage.selection.map(n => n.id), center: v.center, zoom: v.zoom, bounds: v.bounds }))
  function scope() {
    check()
    if (!page || page.removed || page.name !== job.page || page.id === basePageId ||
        (check?.tags ? check.tags.read(page, 'creative-figma-operation') : page.getPluginData('creative-figma-operation')) !== job.parentOperation) throw Error('wrong-draft')
    return page.children.map(n => n.id)
  }
  if (!page || page.id === basePageId) throw Error('wrong-draft')
  if (page.id !== figma.currentPage.id) await page.loadAsync()
  const roots = scope()
  const additional = []
  const guards = []
  for (const id of roots) {
    if (!job.request.frameIds.includes(id)) {
      additional.push(await observe(figma, { kind: 'layers', target: id }, undefined, fn => guards.push(fn)))
      check()
    }
  }
  // The normal snapshot checks the pinned paths and layer trees. Capture a
  // separate native export for every source, in plan order, as pixel evidence.
  let reference = null
  if (job.sourceIds !== undefined) {
    if (!Array.isArray(job.sourceIds) || !job.sourceIds.length || job.sourceIds.length > 16 ||
        job.sourceIds[0] !== job.referenceId) throw Error('stale-baseline')
    reference = []
    let remaining = 32 * 1024 * 1024
    for (const target of job.sourceIds) {
      const request = { kind: 'render', target }
      if (job.derive) request.native = true
      const render = await observe(figma, request)
      check()
      // Stop early even when the PNGs alone would exceed the host's body cap.
      remaining -= render.png.length
      if (remaining < 0) throw Error('payload-too-large')
      reference.push(render)
    }
  } else if (job.referenceId !== null) {
    reference = await observe(figma, { kind: 'render', target: job.referenceId })
    check()
  }
  const draft = await inspectDrafts(figma, { ...job.request, basePageId }, fn => guards.push(fn))
  function unchanged() {
    if (JSON.stringify(scope()) !== JSON.stringify(roots)) throw Error('draft-changed')
    for (const guard of guards) guard()
  }
  if (onGuard) onGuard(unchanged)
  else check.afterRead = unchanged
  if (JSON.stringify(scope()) !== JSON.stringify(roots)) throw Error('draft-changed')
  return { draft, view, roots, additional, reference }
}

export async function revise(figma, job, snapshot, post, check, step, capture, observe, inspectDrafts) {
  step('load-page')
  const coordinated = Array.isArray(job.edit)
  const edits = coordinated ? job.edit : [job.edit]
  if (!edits.length || edits.length > 64) throw Error('unsafe-target')
  const targets = new Map()
  for (const edit of edits) {
    if (!edit || !Array.isArray(edit.path) || edit.path.length < 2 || edit.path[0] !== edit.node ||
        !job.request.frameIds.includes(edit.frame) || edit.node === edit.frame ||
        !['characters', 'opacity', 'x', 'y', 'width'].includes(edit.property)) throw Error('unsafe-target')
    if (!targets.has(edit.node)) targets.set(edit.node, { values: {} })
    const values = targets.get(edit.node).values
    if (edit.property in values || edit.before === edit.value) throw Error('unsafe-target')
    values[edit.property] = edit.value
  }
  for (const edit of edits) {
    if (edit.path.slice(1).some(id => targets.has(id))) throw Error('unsafe-target')
  }
  const page = figma.root.children.find(p => p.id === job.request.pageId)
  if (!page || page.id === job.basePageId || page.id === figma.currentPage.id) throw Error('wrong-draft')
  await page.loadAsync()
  check()

  function mixed(value) {
    return value === 'MIXED' || typeof value === 'symbol' || (value !== undefined && value === figma.mixed)
  }

  // Test the approved final rectangle, even if width and x were proposed in
  // the opposite order. Every owning frame must contain both placements.
  function geometry(node, parents, values) {
    const box = node.absoluteBoundingBox
    if (![node.x, node.y, node.width, node.height].every(Number.isFinite) ||
        !(node.width > 0 && node.height > 0 && box && box.width > 0 && box.height > 0) ||
        node.type === 'TEXT' && (mixed(node.fontName) || mixed(node.fontSize))) throw Error('unsafe-target')
    const x = box.x + ('x' in values ? values.x - node.x : 0)
    const y = box.y + ('y' in values ? values.y - node.y : 0)
    const width = 'width' in values ? values.width : node.width
    for (const parent of parents) {
      const bounds = parent.absoluteBoundingBox
      if (!bounds || !(box.x >= bounds.x && box.y >= bounds.y &&
          box.x + node.width <= bounds.x + bounds.width && box.y + node.height <= bounds.y + bounds.height &&
          x >= bounds.x && y >= bounds.y && x + width <= bounds.x + bounds.width &&
          y + node.height <= bounds.y + bounds.height)) throw Error('unsafe-target')
    }
  }

  function validate(edit, target) {
    const node = target.node
    if (!node || node.removed || node.id !== edit.node || node.type !== edit.type ||
        node[edit.property] !== edit.before || (coordinated && node.name !== edit.name)) throw Error('stale-target')
    let item = node
    const parents = []
    for (const id of edit.path) {
      if (!item || item.removed || item.id !== id) throw Error('stale-target')
      if (item.locked) throw Error('locked-target')
      if (item.visible === false || item.isMask ||
          (item !== node && (item.type !== 'FRAME' || item.layoutMode !== 'NONE'))) throw Error('unsafe-target')
      if (coordinated) {
        const matrix = item.relativeTransform
        if (item.rotation || item.opacity === 0 || (matrix && (matrix[0][0] !== 1 || matrix[0][1] !== 0 ||
            matrix[1][0] !== 0 || matrix[1][1] !== 1))) throw Error('unsafe-target')
        if (item !== node) parents.push(item)
      }
      item = item.parent
    }
    if (!item || item.id !== page.id || edit.path[edit.path.length - 1] !== edit.frame) throw Error('wrong-draft')
    const property = edit.property
    if (property === 'characters') {
      const font = node.fontName
      if (node.autoRename || node.hasMissingFont || mixed(font) || !font || node.type !== 'TEXT' ||
          (target.font && (font.family !== target.font.family || font.style !== target.font.style))) throw Error('unsafe-target')
    }
    const layout = property === 'x' || property === 'y' || property === 'width'
    if (!coordinated) {
      if (layout) throw Error('unsafe-target')
      return
    }
    if (mixed(node.boundVariables) || (node.boundVariables && node.boundVariables[property]) ||
        !(['TEXT', 'RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'VECTOR'].includes(node.type) ||
          layout && node.type === 'FRAME' && node.layoutMode === 'NONE')) throw Error('unsafe-target')
    if (property === 'width' && (node.layoutSizingHorizontal !== 'FIXED' ||
        typeof node.resizeWithoutConstraints !== 'function' ||
        !(node.type === 'RECTANGLE' || node.type === 'FRAME' && node.children.length === 0))) throw Error('unsafe-target')
    if (layout) geometry(node, parents, target.values)
  }

  async function resolve() {
    for (const [id, target] of targets) {
      target.node = await figma.getNodeByIdAsync(id)
      check()
    }
  }
  function validateAll() {
    check()
    if (page.removed || page.name !== job.page || page.id === job.basePageId || page.id === figma.currentPage.id ||
        (check?.tags ? check.tags.read(page, 'creative-figma-operation') : page.getPluginData('creative-figma-operation')) !== job.parentOperation) throw Error('wrong-draft')
    for (const edit of edits) validate(edit, targets.get(edit.node))
  }

  step('validate-target')
  await resolve()
  // A text revision validates its target before capturing the whole frame.
  // Resolve temporary font flags here too, then revalidate every target.
  if (check.fonts) {
    const text = [...targets.values()].filter(t => 'characters' in t.values && t.node?.type === 'TEXT')
    if (text.some(t => t.node.hasMissingFont)) {
      await check.fonts(() => text.map(({ node }) => ({
        id: node.id, type: node.type, fontName: node.fontName, hasMissingFont: node.hasMissingFont,
        characters: node.characters, parent: node.parent?.id
      })), check)
      await resolve()
    }
  }
  validateAll()
  const fonts = new Map()
  for (const target of targets.values()) {
    if (!('characters' in target.values)) continue
    const font = target.node.fontName
    target.font = { family: font.family, style: font.style }
    fonts.set(JSON.stringify(target.font), target.font)
  }
  if (fonts.size) {
    step('load-font')
    for (const font of fonts.values()) {
      try { await figma.loadFontAsync(font) } catch (error) {
        throw check.fontFailure ? check.fontFailure(font) : error
      }
      check()
    }
    step('validate-target')
    await resolve()
    validateAll()
  }
  step('capture-baseline')
  let guard
  const before = await capture(figma, job, check, observe, inspectDrafts, fn => { guard = fn })
  const state = await snapshot()
  validateAll()
  guard()
  step('authorize')
  const baseline = { reference: state.reference, index: state.index, rounds: state.rounds, before }
  if (job.validationOnly === true) return baseline
  const permit = await post('authorize', baseline)
  step('recheck-baseline')
  const current = await snapshot()
  if (JSON.stringify(current) !== JSON.stringify(state)) throw Error('stale-baseline')
  await resolve()
  // No yield from the last all-target preflight through the final readback.
  // Figma has no transaction here. A partial failure must go to observation,
  // never a retry, compensating edit or successful acknowledgement.
  validateAll()
  guard()
  step('assign-property')
  for (const edit of edits) {
    check()
    if (permit.operation !== job.operation || !Number.isFinite(permit.deadline) ||
        !(Date.now() < permit.deadline)) throw Error('stale-baseline')
    const node = targets.get(edit.node).node
    if (node.removed || node[edit.property] !== edit.before) throw Error('stale-target')
    if (edit.property === 'characters') node.characters = edit.value
    else if (edit.property === 'opacity') node.opacity = edit.value
    else if (edit.property === 'x') node.x = edit.value
    else if (edit.property === 'y') node.y = edit.value
    else node.resizeWithoutConstraints(edit.value, node.height)
    if (node[edit.property] !== edit.value) throw Error('stale-target')
  }
  const result = edits.map(edit => {
    const node = targets.get(edit.node).node
    if (node.removed || node[edit.property] !== edit.value) throw Error('stale-target')
    return { node: node.id, property: edit.property, value: node[edit.property] }
  })
  return coordinated ? { edits: result } : result[0]
}
