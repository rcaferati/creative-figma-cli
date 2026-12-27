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
    if (!page || page.removed || page.name !== job.page || (job.appendTo ? page.id !== job.appendTo : page.id === basePageId) ||
        (check?.tags ? check.tags.read(page, 'creative-figma-operation' + (job.appendTo ? '-' + job.parentOperation : '')) : page.getPluginData('creative-figma-operation' + (job.appendTo ? '-' + job.parentOperation : ''))) !== job.parentOperation) throw Error('wrong-draft')
    return page.children.map(n => n.id)
  }
  if (!page || (job.appendTo ? page.id !== job.appendTo : page.id === basePageId)) throw Error('wrong-draft')
  if (page.id !== figma.currentPage.id) await page.loadAsync()
  const roots = scope()
  const additional = []
  const siblings = roots.filter(id => !job.request.frameIds.includes(id))
  const guards = []
  // Preserve the exact layer comparison for unexportable roots. Only a
  // scale-one export of this same frame can support a paint remeasurement.
  const children = new Map(page.children.map(n => [n.id, n]))
  const additionalImages = []
  let budget = (check.limits?.file ?? 0) - 128 * 1024
  for (const id of siblings) {
    const tree = await observe(figma, { kind: 'layers', target: id }, undefined, fn => guards.push(fn))
    additional.push(tree)
    check()
    const node = children.get(id)
    let png = null
    if (budget > 0 && node?.type === 'FRAME' && typeof node.exportAsync === 'function' &&
        tree.layers.some(n => n.absoluteRenderBounds && ['VECTOR','ELLIPSE','RECTANGLE'].includes(n.type))) {
      let bytes
      try { bytes = await node.exportAsync({ format:'PNG', constraint:{ type:'SCALE', value:1 }, useAbsoluteBounds:true }) }
      catch { /* Keep the strict comparison. */ }
      check()
      if (bytes?.length && bytes.length <= 12 * 1024 * 1024 && 4 * Math.ceil(bytes.length / 3) <= budget) {
        png = figma.base64Encode(bytes)
        budget -= png.length
      }
    }
    additionalImages.push(png)
    check()
    if (check.progress) await check.progress('additional', additional.length, siblings.length)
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
      if (check.progress) await check.progress('reference', reference.length, job.sourceIds.length)
    }
  } else if (job.referenceId !== null) {
    reference = await observe(figma, { kind: 'render', target: job.referenceId })
    check()
  }
  const draft = await inspectDrafts(figma, { ...job.request, basePageId, ...(job.appendTo && { appendTo:job.appendTo }) }, fn => guards.push(fn))
  function unchanged() {
    if (JSON.stringify(scope()) !== JSON.stringify(roots)) throw Error('draft-changed')
    for (const guard of guards) guard()
  }
  if (guards.some(guard => guard.components)) unchanged.components = async () => {
    for (const guard of guards) if (guard.components) await guard.components()
  }
  if (onGuard) onGuard(unchanged)
  else check.afterRead = unchanged
  if (JSON.stringify(scope()) !== JSON.stringify(roots)) throw Error('draft-changed')
  return { draft, view, roots, additional, reference, ...(additionalImages.some(Boolean) && { additionalImages }) }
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
        !['characters', 'opacity', 'x', 'y', 'width', 'height', 'name', 'fill', 'fontSize', 'cornerRadius', 'strokeWeight'].includes(edit.property)) throw Error('unsafe-target')
    if (!targets.has(edit.node)) targets.set(edit.node, { values: {} })
    const values = targets.get(edit.node).values
    if (edit.property in values || edit.before === edit.value) throw Error('unsafe-target')
    values[edit.property] = edit.value
  }
  for (const edit of edits) {
    if (edit.path.slice(1).some(id => targets.has(id))) throw Error('unsafe-target')
  }
  const page = figma.root.children.find(p => p.id === job.request.pageId)
  // The target is the verified draft, regardless of which page the user is
  // viewing. An active page is already loaded. Never select it or navigate.
  if (!page || (job.appendTo ? page.id !== job.appendTo : page.id === job.basePageId)) throw Error('wrong-draft')
  if (page.id !== figma.currentPage.id) await page.loadAsync()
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
    const height = 'height' in values ? values.height : node.height
    const width = 'width' in values ? values.width : node.width
    for (const parent of parents) {
      const bounds = parent.absoluteBoundingBox
      if (!bounds || !(box.x >= bounds.x && box.y >= bounds.y &&
          box.x + node.width <= bounds.x + bounds.width && box.y + node.height <= bounds.y + bounds.height &&
          x >= bounds.x && y >= bounds.y && x + width <= bounds.x + bounds.width &&
          y + height <= bounds.y + bounds.height)) throw Error('unsafe-target')
    }
  }

  function current(node, property) {
    if (property !== 'fill') return node[property]
    const paints = node.fills
    if (!Array.isArray(paints) || paints.length !== 1 || paints[0].type !== 'SOLID' ||
        node.fillStyleId || node.boundVariables?.fills || paints[0].boundVariables?.color) throw Error('unsafe-target')
    return '#' + ['r','g','b'].map(k => Math.round(255 * paints[0].color[k]).toString(16).padStart(2, '0')).join('')
  }

  function validate(edit, target) {
    const node = target.node
    if (!node || node.removed || node.id !== edit.node || node.type !== edit.type ||
        current(node, edit.property) !== edit.before || (coordinated && node.name !== edit.name)) throw Error('stale-target')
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
    if (property === 'characters' || property === 'fontSize') {
      const font = node.fontName
      if (node.autoRename || node.hasMissingFont || mixed(font) || !font || node.type !== 'TEXT' ||
          (target.font && (font.family !== target.font.family || font.style !== target.font.style))) throw Error('unsafe-target')
    }
    const layout = property !== 'characters' && property !== 'opacity'
    if (property === 'fontSize' && node.textStyleId || property === 'strokeWeight' && node.strokeStyleId ||
        property === 'name' && node.autoRename) throw Error('unsafe-target')
    if (!coordinated) {
      if (layout) throw Error('unsafe-target')
      return
    }
    if (mixed(node.boundVariables) || (node.boundVariables && node.boundVariables[property]) ||
        !(['TEXT', 'RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'VECTOR'].includes(node.type) ||
          layout && node.type === 'FRAME' && node.layoutMode === 'NONE')) throw Error('unsafe-target')
    if ((property === 'width' || property === 'height') &&
        ((property === 'width' ? node.layoutSizingHorizontal : node.layoutSizingVertical) !== 'FIXED' ||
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
    if (page.removed || page.name !== job.page || page.id !== job.request.pageId || (job.appendTo ? page.id !== job.appendTo : page.id === job.basePageId) ||
        (check?.tags ? check.tags.read(page, 'creative-figma-operation' + (job.appendTo ? '-' + job.parentOperation : '')) : page.getPluginData('creative-figma-operation' + (job.appendTo ? '-' + job.parentOperation : ''))) !== job.parentOperation) throw Error('wrong-draft')
    for (const edit of edits) validate(edit, targets.get(edit.node))
  }

  step('validate-target')
  await resolve()
  // A text revision validates its target before capturing the whole frame.
  // Resolve temporary font flags here too, then revalidate every target.
  if (check.fonts) {
    const text = [...targets.values()].filter(t => ('characters' in t.values || 'fontSize' in t.values) && t.node?.type === 'TEXT')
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
    if (!('characters' in target.values || 'fontSize' in target.values)) continue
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
  const guards = []
  const pin = fn => guards.push(fn)
  const before = await capture(figma, job, check, observe, inspectDrafts, pin)
  const state = await snapshot(pin)
  validateAll()
  for (const guard of guards) guard()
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
  try {
    active()
    for (const guard of guards) if (guard.components) await guard.components()
    // The captured objects must still be attached to the authorized tree.
    validateAll()
    for (const guard of guards) guard()
    active()
  } catch (error) {
    if (permit.operation === job.operation && permit.refusal) {
      try { await post('refuse', { operation: job.operation, refusal: permit.refusal }) } catch {}
    }
    throw error
  }
  // Never return a permit after even one setter was attempted.
  step('assign-property')
  const finishBy = permit.finishBy ?? Date.now() + 180000
  for (const edit of edits) {
    if (edit === edits[0]) active()
    check()
    if (!Number.isFinite(finishBy) || Date.now() >= finishBy) throw Error('bridge-timeout')
    const node = targets.get(edit.node).node
    if (node.removed || current(node, edit.property) !== edit.before) throw Error('stale-target')
    if (edit.property === 'characters') node.characters = edit.value
    else if (edit.property === 'opacity') node.opacity = edit.value
    else if (edit.property === 'x') node.x = edit.value
    else if (edit.property === 'y') node.y = edit.value
    else if (edit.property === 'width') node.resizeWithoutConstraints(edit.value, node.height)
    else if (edit.property === 'height') node.resizeWithoutConstraints(node.width, edit.value)
    else if (edit.property === 'fill') {
      const color = {}
      for (const [i,k] of ['r','g','b'].entries()) color[k] = Math.fround(parseInt(edit.value.slice(i*2+1, i*2+3), 16) / 255)
      node.fills = [{ ...node.fills[0], color }]
    } else if (edit.property === 'name') node.name = edit.value
    else if (edit.property === 'fontSize') node.fontSize = edit.value
    else if (edit.property === 'cornerRadius') node.cornerRadius = edit.value
    else if (edit.property === 'strokeWeight') node.strokeWeight = edit.value
    else throw Error('unsafe-target')
    if (current(node, edit.property) !== edit.value) throw Error('stale-target')
  }
  const result = edits.map(edit => {
    const node = targets.get(edit.node).node
    if (node.removed || current(node, edit.property) !== edit.value) throw Error('stale-target')
    return { node: node.id, property: edit.property, value: current(node, edit.property) }
  })
  return coordinated ? { edits: result } : result[0]
}
