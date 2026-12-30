// Serialized into the development plugin. Keep this function self-contained.
// The reader accepts data requests only. It has no script or mutation path.
export async function observe(figma, request, fonts, onGuard, documentResident, loaded) {
  const limit = 10000
  function check(condition, message) {
    if (!condition) throw new Error(message)
  }
  check(request && typeof request === 'object' && !Array.isArray(request), 'Invalid read request')
  const { kind, target, targets } = request
  check(['index', 'children', 'text', 'layers', 'render', 'sources'].includes(kind), 'Unknown read kind')
  const id = value => typeof value === 'string' && value.length <= 512 && /^I?\d+:\d+(;\d+:\d+)*$/.test(value)
  const keys = Object.keys(request)
  const native = keys.includes('native')
  const pinned = keys.includes('basePageId')
  if (native) check(request.native === true && (kind === 'sources' || kind === 'render'), 'Invalid read scope')
  if (pinned) check(kind === 'index' && id(request.basePageId), 'Invalid read scope')
  check(keys.includes('kind') && keys.length === (native ? 3 : kind === 'index' && !pinned ? 1 : 2), 'Invalid read scope')
  if (kind === 'sources') {
    check(keys.includes('targets') && Array.isArray(targets) &&
      targets.length > 0 && targets.length <= 16 && new Set(targets).size === targets.length &&
      Array.from(targets).every(id), 'Invalid read scope')
  } else if (kind !== 'index') {
    check(keys.includes('target') && id(target), 'Invalid read scope')
  }

  // Document-bound reads pin data by ID and keep checking file identity.
  // Other readers also pin the operator's view. Never restore a changed view.
  const key = () => { try { return figma.fileKey || '' } catch { return '' } }
  function context() {
    if (documentResident === true) return JSON.stringify([key(), figma.root.id, figma.root.name])
    const page = figma.currentPage
    const view = figma.viewport
    return JSON.stringify([key(), figma.root.id, figma.root.name, page.id,
      (page.selection || []).map(node => node.id),
      view && view.center, view && view.zoom, view && view.bounds])
  }
  const initial = context()
  function checkContext() {
    check(context() === initial, 'Document or view changed during read')
  }
  if (kind === 'index' || kind === 'children') {
    let page = figma.currentPage
    // A fresh index describes the visible page. A staged operation re-reads
    // the original page's children even if the operator has since navigated.
    if (kind === 'children' || pinned) {
      const pageId = pinned ? request.basePageId : target
      check(/^\d+:\d+$/.test(pageId), 'Invalid page target')
      function findPage() {
        const matches = figma.root.children.filter(node => node.id === pageId)
        check(matches.length === 1 && matches[0].type === 'PAGE' && !matches[0].removed,
          pinned ? 'index-changed' : 'Missing or invalid page target')
        return matches[0]
      }
      page = findPage()
      if (page.id !== figma.currentPage.id) {
        const name = page.name
        const index = figma.root.children.findIndex(node => node.id === pageId)
        await page.loadAsync()
        checkContext()
        page = findPage()
        check(figma.root.children[index]?.id === pageId && page.name === name,
          pinned ? 'index-changed' : 'Page changed during read')
      }
    }
    function capture(current) {
      const pages = figma.root.children
      const children = current.children
      check(pages.length <= limit && children.length <= limit, 'Index exceeds read limit')
      const entries = children.map(node => ({ id: node.id, name: node.name, type: node.type }))
      return kind === 'children' ? { kind, target, children: entries } : {
        kind, pageId: current.id, pages: pages.map(node => ({ id: node.id, name: node.name })), children: entries
      }
    }
    const result = capture(page)
    if (onGuard) onGuard(() => {
      const current = figma.root.children.find(n => n.id === page.id)
      check(current && current.type === 'PAGE' && !current.removed &&
        JSON.stringify(capture(current)) === JSON.stringify(result), 'index-changed')
      checkContext()
    })
    checkContext()
    return result
  }

  const properties = (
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
  function snapshot(node, remaining = limit, instances) {
    const entries = []
    const stack = [{ node, parentId: null }]
    let count = 0
    while (stack.length) {
      const { node, parentId } = stack.pop()
      if (native) check(!node.removed && (parentId === null || (node.parent && node.parent.id === parentId)),
        'Source layer moved during read')
      const children = node.children || []
      check(++count + stack.length + children.length <= remaining, 'Subtree exceeds read limit')
      if (kind === 'text') {
        if (node.type === 'TEXT') entries.push({ id: node.id, characters: node.characters })
      } else {
        const layer = { id: node.id, parentId, type: node.type, name: node.name }
        for (const field of properties) {
          if (field in node) layer[field] = node[field]
        }
        if (node.type === 'TEXT') {
          if (native && 'autoRename' in node) {
            check(typeof node.autoRename === 'boolean', 'Invalid source text naming mode')
            if (node.autoRename) layer.autoRename = true
          }
          if (node.getStyledTextSegments) layer.segments = node.getStyledTextSegments(spans)
        }
        if (node.type === 'INSTANCE' && instances) instances.set(node.id, node)
        entries.push(layer)
      }
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], parentId: node.id })
      }
    }
    // Capture by value. Host objects and mixed text attributes must survive JSON.
    const mixed = figma.mixed
    return JSON.stringify(entries, (key, value) =>
      typeof value === 'symbol' || (value !== undefined && value === mixed) ? 'MIXED' : value)
  }
  const missing = layer => layer.type === 'TEXT' && layer.hasMissingFont === true
  if (kind === 'sources' || native) {
    // Capture an ordered ancestry including sibling positions. Do not enumerate
    // children on another page until it has been loaded without selecting it.
    function resolve(path) {
      let parent = figma.root
      for (const step of path) {
        const siblings = parent.children
        if (step.index === undefined) step.index = siblings.findIndex(n => n.id === step.id)
        const child = siblings[step.index]
        check(child && !child.removed && child.id === step.id && child.parent && child.parent.id === parent.id &&
          child.type === step.type && child.name === step.name, 'Source moved during read')
        if (native) check(Boolean(child.locked) === Boolean(step.locked), 'Source lock changed during read')
        parent = child
      }
      return parent
    }
    const loaded = new Set([figma.currentPage.id])
    const sources = []
    const snapshots = []
    const instances = native ? new Map() : null
    let remaining = limit
    const selected = kind === 'sources' ? targets : [target]
    for (const target of selected) {
      const node = await figma.getNodeByIdAsync(target)
      checkContext()
      check(node && !node.removed && node.id === target && node.type !== 'PAGE' &&
        node.type !== 'DOCUMENT', 'Missing or invalid source target')
      const path = []
      let cursor = node
      while (true) {
        check(cursor && !cursor.removed && path.length < 128, 'Invalid source path or depth limit')
        const step = { id: cursor.id, type: cursor.type, name: cursor.name }
        if (native && cursor.locked) step.locked = true
        path.push(step)
        if (cursor.type === 'PAGE') break
        cursor = cursor.parent
      }
      path.reverse()
      if (!loaded.has(cursor.id)) {
        path[0].index = figma.root.children.findIndex(page => page.id === cursor.id)
        check(path[0].index >= 0, 'Missing source page')
        await cursor.loadAsync()
        checkContext()
        loaded.add(cursor.id)
      }
      const before = snapshot(resolve(path), remaining, instances)
      const layers = JSON.parse(before)
      remaining -= layers.length
      snapshots.push(before)
      sources.push({ target, path, layers })
      checkContext()
    }
    if (fonts && sources.some(source => source.layers.some(missing))) {
      let first = true
      await fonts(() => {
        if (!first) {
          for (const [i, source] of sources.entries()) {
            snapshots[i] = snapshot(resolve(source.path))
            source.layers = JSON.parse(snapshots[i])
          }
        }
        first = false
        return sources.flatMap(source => source.layers)
      }, checkContext)
    }
    // The last lookup, page load, component resolution or export could have
    // changed an earlier source. Repeat a synchronous pass across the set.
    function unchanged() {
      for (let i = 0; i < sources.length; i++) {
        check(snapshot(resolve(sources[i].path)) === snapshots[i], 'Source changed during read')
      }
      checkContext()
    }
    unchanged()
    if (native) {
      const links = new Map()
      async function components(verify) {
        for (const [id, node] of instances) {
          const component = await node.getMainComponentAsync()
          checkContext()
          check(component === null || (component && !component.removed &&
            typeof component.id === 'string' && /^\d+:\d+$/.test(component.id)), 'Invalid component link')
          const value = component === null ? null : component.id
          if (verify) check(links.get(id) === value, 'Source component changed during read')
          else links.set(id, value)
        }
      }
      if (instances.size) {
        await components(false)
        unchanged()
      }
      let png
      if (kind === 'render') {
        const bytes = await resolve(sources[0].path).exportAsync({
          format: 'PNG', constraint: { type: 'SCALE', value: 1 }, useAbsoluteBounds: true
        })
        unchanged()
        check(bytes.length > 0 && bytes.length <= 12 * 1024 * 1024, 'Invalid PNG size')
        png = figma.base64Encode(bytes)
      }
      if (instances.size) {
        await components(true)
        unchanged()
        if (onGuard) unchanged.components = () => components(true)
        for (const source of sources) {
          for (const layer of source.layers) {
            if (layer.type === 'INSTANCE') layer.mainComponentId = links.get(layer.id)
          }
        }
      }
      if (kind === 'render') return { kind, target, layers: sources[0].layers, png }
    }
    if (onGuard) onGuard(unchanged)
    return { kind, sources }
  }

  function owner(node) {
    check(node && !node.removed && node.id === target && node.type !== 'PAGE' &&
      node.type !== 'DOCUMENT', 'Missing or invalid scene target')
    let page = node.parent
    while (page && page.type !== 'PAGE') page = page.parent
    check(page && !page.removed, 'Missing target page')
    return page
  }
  // Only appendEvidence can pass a direct child of an already loaded page.
  // This handle is local to one capture and never part of the wire request.
  const root = loaded ? loaded.node : await figma.getNodeByIdAsync(target)
  checkContext()
  const page = owner(root)
  const pageId = page.id
  const parentId = root.parent.id
  if (loaded) {
    check(kind === 'layers' && pageId === loaded.page.id && parentId === pageId,
      'Target moved during read')
  } else if (pageId !== figma.currentPage.id) {
    await page.loadAsync()
    checkContext()
    check(owner(root).id === pageId && root.parent.id === parentId, 'Target moved during read')
  }
  let before = snapshot(root)
  checkContext()
  if (kind === 'text') return { kind, target, texts: JSON.parse(before) }
  let layers = JSON.parse(before)
  if (fonts && layers.some(missing)) {
    let first = true
    layers = await fonts(() => {
      if (first) { first = false; return layers }
      before = snapshot(root)
      return JSON.parse(before)
    }, () => {
      checkContext()
      check(owner(root).id === pageId && root.parent.id === parentId, 'Target moved during read')
    })
  }
  if (kind === 'layers') {
    if (onGuard) onGuard(() => {
      checkContext()
      check(owner(root).id === pageId && root.parent.id === parentId &&
        snapshot(root) === before, 'reference-changed')
    })
    return { kind, target, layers }
  }

  const bytes = await root.exportAsync({
    format: 'PNG', constraint: { type: 'SCALE', value: 1 }, useAbsoluteBounds: true
  })
  checkContext()
  check(bytes.length > 0 && bytes.length <= 12 * 1024 * 1024, 'Invalid PNG size')
  const current = await figma.getNodeByIdAsync(target)
  checkContext()
  check(owner(current).id === pageId && current.parent.id === parentId && snapshot(current) === before,
    'Target changed during render')
  checkContext()
  return { kind, target, layers, png: figma.base64Encode(bytes) }
}
