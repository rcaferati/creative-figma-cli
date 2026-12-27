// Serialized into a fresh observer. It receives IDs only, never drawing code.
export async function inspectDrafts(figma, request, onGuard, fonts, onFrame, documentResident) {
  function check(ok, message) {
    if (!ok) throw new Error(message)
  }
  const directId = id => typeof id === 'string' && id.length <= 512 && /^\d+:\d+$/.test(id)
  const pinned = request && Object.prototype.hasOwnProperty.call(request, 'basePageId')
  check(request && typeof request === 'object' && !Array.isArray(request) &&
    Object.keys(request).length === (pinned ? 3 : 2) + (request.appendTo ? 1 : 0) && directId(request.pageId) &&
    (!request.appendTo || (pinned && request.appendTo === request.pageId)) &&
    (!pinned || directId(request.basePageId)) &&
    Array.isArray(request.frameIds) && request.frameIds.length && request.frameIds.length <= 8 &&
    request.frameIds.every(directId), 'Invalid draft request')
  const pageId = request.pageId
  const basePageId = pinned ? request.basePageId : figma.currentPage.id
  const frameIds = request.frameIds.slice()
  const wanted = new Set(frameIds)
  check(wanted.size === frameIds.length && !wanted.has(pageId), 'Ambiguous draft request')

  const key = () => { try { return figma.fileKey || '' } catch { return '' } }
  function view() {
    if (documentResident === true && pinned) return JSON.stringify([key(), figma.root.id, figma.root.name])
    const active = figma.currentPage
    const camera = figma.viewport
    return JSON.stringify([key(), figma.root.id, figma.root.name, active.id,
      active.selection.map(node => node.id), camera.center, camera.zoom, camera.bounds])
  }
  const initial = view()
  function checkView() {
    check(view() === initial, 'Operator view changed during draft inspection')
  }
  function findPage() {
    checkView()
    const pages = figma.root.children.filter(node => node.id === pageId)
    // Separation is a property of the original file and draft, independent
    // of the page the operator is viewing during this read.
    const base = figma.root.children.filter(node => node.id === basePageId)
    check((basePageId !== pageId || request.appendTo === pageId) && base.length === 1 && base[0].type === 'PAGE' && !base[0].removed &&
      pages.length === 1 && pages[0].type === 'PAGE' && !pages[0].removed, 'Expected a separate draft page')
    return pages[0]
  }
  const draft = findPage()
  if (figma.currentPage.id !== pageId) await draft.loadAsync()
  function members() {
    const page = findPage()
    const frames = page.children.filter(node => wanted.has(node.id))
    const order = frames.map(node => node.id)
    check(order.length === wanted.size && new Set(order).size === wanted.size &&
      frames.every(node => !node.removed && node.type === 'FRAME' && node.parent.id === pageId),
      'Draft membership changed')
    return { pageId, pageName: page.name, order, frames: frameIds.map(id => frames.find(node => node.id === id)) }
  }

  // Host node properties are often inherited getters. Capture their values
  // explicitly, including mixed text runs, native overrides and instance text.
  const fields = (
    'visible locked x y width height relativeTransform absoluteBoundingBox absoluteRenderBounds ' +
    'rotation opacity blendMode fills strokes strokeWeight strokeAlign strokeCap strokeJoin dashPattern ' +
    'strokeTopWeight strokeRightWeight strokeBottomWeight strokeLeftWeight effects cornerRadius ' +
    'topLeftRadius topRightRadius bottomRightRadius bottomLeftRadius cornerSmoothing clipsContent ' +
    'layoutMode layoutWrap layoutPositioning layoutSizingHorizontal layoutSizingVertical layoutGrow ' +
    'layoutAlign itemSpacing paddingTop paddingRight paddingBottom paddingLeft primaryAxisAlignItems ' +
    'counterAxisAlignItems constraints textAlignHorizontal textAlignVertical textAutoResize paragraphSpacing ' +
    'vectorPaths arcData pointCount innerRadius characters textTruncation maxLines paragraphIndent ' +
    'textCase textDecoration fontName fontSize fontWeight letterSpacing lineHeight hasMissingFont ' +
    'boundVariables maskType isMask exportSettings fillStyleId strokeStyleId textStyleId effectStyleId ' +
    'explicitVariableModes componentProperties overrides'
  ).split(' ')
  const spans = ['fontName', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
    'fills', 'textDecoration', 'textCase', 'hyperlink', 'textStyleId']
  function snapshot(instances) {
    const result = members()
    const seen = new Set()
    result.frames = result.frames.map(root => {
      const layers = []
      const stack = [{ node: root, parentId: null }]
      while (stack.length) {
        const { node, parentId } = stack.pop()
        check(!node.removed && node.id !== pageId && !seen.has(node.id) && node.parent.id === (parentId || pageId),
          'Draft layer changed or repeated')
        const children = node.children || []
        seen.add(node.id)
        check(seen.size + stack.length + children.length <= 10000, 'Draft layer limit exceeded')
        const layer = { id: node.id, parentId, name: node.name, type: node.type }
        for (const key of fields) {
          if (key in node) layer[key] = node[key]
        }
        if (node.type === 'TEXT') {
          // Only record the restriction. Manually named text stays byte-compatible
          // with older reviews that predate this flag.
          if (node.autoRename) layer.autoRename = true
          if (node.getStyledTextSegments) layer.segments = node.getStyledTextSegments(spans)
        }
        if (node.type === 'INSTANCE' && instances) instances.push(node)
        layers.push(layer)
        for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], parentId: node.id })
      }
      return { id: root.id, name: root.name, width: root.width, height: root.height, layers }
    })
    return JSON.stringify(result, (key, value) =>
      typeof value === 'symbol' || (value !== undefined && value === figma.mixed) ? 'MIXED' : value)
  }

  const instances = []
  let before = snapshot(instances)
  let remaining = 30 * 1024 * 1024 - frameIds.length * 10
  check(before.length <= remaining, 'Draft evidence too large')
  let result = JSON.parse(before)
  if (fonts && result.frames.some(f => f.layers.some(n => n.type === 'TEXT' && n.hasMissingFont === true))) {
    const original = result
    let first = true
    await fonts(() => {
      if (!first) {
        before = snapshot()
        check(before.length <= remaining, 'Draft evidence too large')
        result = JSON.parse(before)
        check(result.pageName === original.pageName &&
          result.order.every((id, i) => id === original.order[i]), 'draft-changed')
      }
      first = false
      return result.frames.flatMap(f => f.layers)
    }, checkView)
  }
  // Reserve UTF-8 bytes for JSON and the additional PNG / component fields.
  // Count valid surrogate pairs as four bytes without relying on TextEncoder.
  for (let i = 0; i < before.length; i++) {
    const code = before.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) { remaining -= 4; i++ }
    else remaining -= code < 128 ? 1 : code < 2048 ? 2 : 3
  }
  check(remaining >= 0, 'Draft evidence too large')
  async function component(node) {
    const source = await node.getMainComponentAsync()
    checkView()
    return source ? source.id : null
  }
  const links = new Map()
  for (const node of instances) {
    const id = await component(node)
    links.set(node.id, id)
    remaining -= 24 + (id ? id.length : 0)
    check(remaining >= 0, 'Draft evidence too large')
  }
  for (const frame of result.frames) {
    for (const layer of frame.layers) {
      if (links.has(layer.id)) layer.mainComponentId = links.get(layer.id)
    }
    const current = members()
    check(current.order.every((id, i) => id === result.order[i]), 'Draft order changed')
    const root = current.frames.find(node => node.id === frame.id)
    const bytes = await root.exportAsync({
      format: 'PNG', constraint: { type: 'SCALE', value: 1 }, useAbsoluteBounds: true
    })
    checkView()
    check(bytes.length > 0 && bytes.length <= 12 * 1024 * 1024, 'Invalid draft PNG size')
    remaining -= 4 * Math.ceil(bytes.length / 3)
    check(remaining >= 0, 'Draft evidence too large')
    frame.png = figma.base64Encode(bytes)
    if (onFrame) {
      await onFrame(frame.id, frame.png)
      checkView()
      frame.png = null
    }
  }
  async function components() {
    for (const node of instances) {
      check(await component(node) === links.get(node.id), 'Draft component changed')
    }
  }
  if (instances.length) await components()
  // Check all frames together. Exporting the last can race an edit to the first.
  check(snapshot() === before, 'Draft changed during export')
  if (onGuard) {
    const unchanged = () => check(snapshot() === before, 'draft-changed')
    if (instances.length) unchanged.components = components
    onGuard(unchanged)
  }
  checkView()
  return result
}
