// Serialized inside the trusted one-shot writer only. Resolve IDs through the
// observed paths so there is no await between validation, cloning and placement.
export function derivationTools(figma, page, before, currentDraft, owned, refs) {
  const pins = new Map(before.reference.sources.map(pin => [pin.target, pin]))
  const originals = new Set([page.id, figma.root.id])
  for (const node of before.index.pages) originals.add(node.id)
  for (const node of before.index.children) originals.add(node.id)
  for (const pin of pins.values()) {
    for (const step of pin.path) originals.add(step.id)
    for (const layer of pin.layers) {
      originals.add(layer.id)
      if (layer.mainComponentId) originals.add(layer.mainComponentId)
    }
  }
  const copies = new Set()
  const records = []
  let failed = false
  function require(ok, reason) {
    if (!ok) throw Error(reason)
  }
  function destination(parent) {
    require(parent && (parent === page || owned.has(parent)) &&
      typeof parent.appendChild === 'function', 'wrong-draft')
    const chain = []
    // An ancestor fetched via .parent can be another native wrapper for
    // the same node. The caller must supply the actual retained handle.
    const available = new Set()
    for (const node of owned) if (!node.removed) available.add(node.id)
    for (let node = parent; node.id !== page.id; node = node.parent) {
      require(!node.removed && !originals.has(node.id) && !copies.has(node.id) &&
        node.type !== 'INSTANCE' && available.delete(node.id) && chain.length < 10000 &&
        node.parent && node.parent.children.some(n => n.id === node.id), 'wrong-draft')
      require(!node.locked, 'locked-target')
      chain.push(node.id)
    }
    return chain
  }
  // Read the synchronous properties of exactly this subtree. Main component
  // lookups are async and are checked independently before and after the write.
  function collect(root, pin, reason) {
    const nodes = []
    const stack = [{ node: root, parentId: null }]
    const tree = []
    while (stack.length) {
      const { node, parentId } = stack.pop()
      const layer = pin.layers[nodes.length]
      require(layer && node && !node.removed && node.type === layer.type &&
        (parentId === null || node.parent && node.parent.id === parentId), reason)
      const item = {}
      for (const field of Object.keys(layer)) {
        if (field === 'mainComponentId') continue
        if (field === 'parentId') item.parentId = parentId
        else if (field === 'segments') item.segments = node.getStyledTextSegments([
          'fontName', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
          'fills', 'textDecoration', 'textCase', 'hyperlink', 'textStyleId'
        ])
        else item[field] = node[field]
      }
      const children = node.children || []
      nodes.push(node)
      tree.push(item)
      require(nodes.length + stack.length + children.length <= pin.layers.length, reason)
      for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], parentId: node.id })
    }
    require(nodes.length === pin.layers.length, reason)
    const signature = JSON.stringify(tree, (k, v) =>
      typeof v === 'symbol' || (v !== undefined && v === figma.mixed) ? 'MIXED' : v)
    return { nodes, signature }
  }
  // Detect edits since placement. The independent observer also verifies
  // translation of world bounds and proves fidelity against the source.
  function content(signature) {
    const tree = JSON.parse(signature)
    for (const layer of tree) {
      delete layer.absoluteBoundingBox
      delete layer.absoluteRenderBounds
    }
    const root = tree[0]
    delete root.x
    delete root.y
    if (root.relativeTransform) {
      root.relativeTransform[0][2] = 0
      root.relativeTransform[1][2] = 0
    }
    return JSON.stringify(tree)
  }
  function resolve(pin) {
    let node = figma.root
    for (const step of pin.path) {
      const child = node.children && node.children[step.index]
      require(child && !child.removed && child.id === step.id && child.name === step.name &&
        child.type === step.type && child.parent && child.parent.id === node.id, 'stale-source')
      require(!child.locked, 'locked-target')
      node = child
    }
    require(node.id === pin.target && typeof node.clone === 'function', 'invalid-derivation')
    const { signature } = collect(node, pin, 'stale-source')
    require(signature === JSON.stringify(pin.layers, (k, v) => k === 'mainComponentId' ? undefined : v),
      'stale-source')
    return node
  }
  function place(parent, pin) {
    currentDraft()
    const chain = destination(parent)
    const source = resolve(pin)
    require(parent !== page || source.type === 'FRAME', 'wrong-draft')
    require(records.length < 128 && copies.size + pin.layers.length <= 10000, 'invalid-derivation')
    // Native clones may start detached, beside the source, or on the active
    // page. Never reparent an existing handle returned in place of a clone.
    const known = new Set(originals)
    for (const node of owned) known.add(node.id)
    for (const origin of [source.parent, figma.currentPage, parent]) {
      for (const child of origin.children) known.add(child.id)
    }
    let copy, origin, initial
    try {
      copy = source.clone()
      origin = copy.parent && copy.parent.id
      require(!origin || origin === source.parent.id || origin === figma.currentPage.id,
        'placement-uncertain')
      const observed = collect(copy, pin, 'placement-uncertain')
      for (const node of observed.nodes) {
        require(typeof node.id === 'string' && node.id.length > 0 && !known.has(node.id), 'placement-uncertain')
        known.add(node.id)
      }
      initial = observed
      for (const node of initial.nodes) {
        owned.add(node)
        copies.add(node.id)
      }
      parent.appendChild(copy)
      require(copy.parent && copy.parent.id === parent.id &&
        parent.children.some(child => child.id === copy.id), 'placement-failed')
    } catch {
      // Cleanup is limited to a known fresh, unchanged subtree during this
      // synchronous call. Any other outcome requires read-only inspection.
      try {
        const actual = copy && copy.parent && copy.parent.id
        require(initial && !copy.removed && (actual === origin || actual === parent.id) &&
          collect(copy, pin, 'placement-uncertain').signature === initial.signature, 'placement-uncertain')
        copy.remove()
        require(copy.removed, 'placement-uncertain')
      } catch { throw Error('placement-uncertain') }
      throw Error('placement-failed')
    }
    if (copy.name !== source.name && !copy.autoRename) copy.name = source.name
    const placed = collect(copy, pin, 'placement-failed')
    require(placed.nodes.every((n, i) => n.id === initial.nodes[i].id), 'placement-failed')
    records.push({ pin, copy, parent, chain, handles: initial.nodes, retained: content(placed.signature) })
    return copy
  }
  function cloneIn(parent, source) {
    require(!failed, 'invalid-derivation')
    failed = true
    const id = typeof source === 'string' ? source : source && source.id
    require(pins.has(id) && (typeof source === 'string' || refs.get(id) === source), 'invalid-derivation')
    const copy = place(parent, pins.get(id))
    failed = false
    return copy
  }
  function finish(frames) {
    currentDraft()
    require(!failed && pins.size > 0 && new Set(records.map(r => r.pin.target)).size === pins.size,
      'invalid-derivation')
    for (const pin of pins.values()) resolve(pin)
    return records.map(({ pin, copy, parent, chain, handles, retained }) => {
      require(JSON.stringify(destination(parent)) === JSON.stringify(chain) &&
        !copy.removed && copy.parent && copy.parent.id === parent.id &&
        parent.children.some(n => n.id === copy.id), 'placement-failed')
      const frame = chain.length ? chain[chain.length - 1] : copy.id
      require(frames.some(f => f.id === frame), 'invalid-derivation')
      const { nodes, signature } = collect(copy, pin, 'placement-failed')
      require(content(signature) === retained && handles.every(node => owned.has(node) && !node.removed) &&
        nodes.every(node => copies.has(node.id)),
        'placement-failed')
      return { source: pin.target, copy: copy.id, parent: parent.id, frame }
    })
  }
  return { cloneIn, finish }
}
