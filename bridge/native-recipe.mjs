// Runs inside the paired editor. No source, arbitrary dispatch or editor
// controls cross this boundary. Handles are scoped to this one drawing.
export async function nativeRecipe(api, page, options, check, exchange) {
  const allowed = words => new Set(words.split(/\s+/))
  const factories = allowed('createFrame createComponent createRectangle createEllipse createPolygon createStar createLine createText createVector createSection createNodeFromSvg createSlice createTransformGroup')
  const combinations = allowed('group union subtract intersect exclude flatten combineAsVariants')
  const properties = allowed(`
    name visible locked opacity blendMode isMask maskType x y rotation relativeTransform
    constrainProportions constraints clipsContent fills strokes effects backgrounds
    strokeWeight strokeAlign strokeJoin strokeCap strokeMiterLimit dashPattern strokeTopWeight
    strokeRightWeight strokeBottomWeight strokeLeftWeight cornerRadius cornerSmoothing
    topLeftRadius topRightRadius bottomLeftRadius bottomRightRadius arcData pointCount innerRadius
    vectorPaths vectorNetwork handleMirroring windingRule fillStyleId strokeStyleId effectStyleId
    layoutMode layoutWrap layoutAlign layoutGrow layoutPositioning layoutSizingHorizontal layoutSizingVertical
    paddingLeft paddingRight paddingTop paddingBottom itemSpacing counterAxisSpacing itemReverseZIndex
    primaryAxisSizingMode counterAxisSizingMode primaryAxisAlignItems counterAxisAlignItems
    counterAxisAlignContent strokesIncludedInLayout minWidth maxWidth minHeight maxHeight layoutGrids
    gridRowCount gridColumnCount gridRowGap gridColumnGap gridRowsSizing gridColumnsSizing
    gridRowSpan gridColumnSpan gridChildHorizontalAlign gridChildVerticalAlign
    characters fontName fontSize lineHeight letterSpacing textAlignHorizontal textAlignVertical
    textAutoResize textCase textDecoration textTruncation maxLines paragraphIndent paragraphSpacing
    listSpacing hangingPunctuation hangingList hyperlink autoRename textStyleId
    exportSettings expanded description descriptionMarkdown documentationLinks`)
  const readable = allowed('id type width height removed absoluteTransform absoluteBoundingBox absoluteRenderBounds hasMissingFont fontWeight componentProperties')
  const ancestry = allowed('id type name width height locked removed')
  const mutations = allowed(`resize resizeWithoutConstraints rescale remove setProperties setVectorNetworkAsync
    setRangeFontName setRangeFontSize setRangeTextCase setRangeTextDecoration setRangeLetterSpacing
    setRangeLineHeight setRangeFills setRangeHyperlink setRangeListOptions setRangeIndentation
    setRangeParagraphIndent setRangeParagraphSpacing insertCharacters deleteCharacters`)
  const reads = allowed(`getRangeFontName getRangeFontSize getRangeAllFontNames getRangeTextCase getRangeTextDecoration
    getRangeLetterSpacing getRangeLineHeight getRangeFills getRangeHyperlink getStyledTextSegments`)
  const handles = new Map([[0, {node:page, role:'page'}]])
  const ids = new Map([[page.id, 0]])
  let next = -1, serial = 0
  const guard = ok => { if (!ok) throw Error('invalid-task') }
  function describe(id) {
    const {node, role} = handles.get(id)
    if (role === 'source' || role === 'ancestor') {
      return { $node:id, readOnly:true, component:role === 'source' && node.type === 'COMPONENT' }
    }
    return { $node:id }
  }
  function retain(id, node, role) {
    guard(node && !handles.has(id) && handles.size < 32768)
    if (role !== 'image') {
      guard(typeof node.id === 'string' && !ids.has(node.id))
      ids.set(node.id, id)
    }
    handles.set(id, {node, role})
    return describe(id)
  }
  function reference(node, role) {
    if (!node) return null
    if (role !== 'image' && ids.has(node.id)) {
      const id = ids.get(node.id)
      const entry = get(id, ['source','ancestor'])
      // An ancestor may separately be requested as a pinned source.
      if (role === 'source') entry.role = 'source'
      return describe(id)
    }
    return retain(next--, node, role)
  }
  // Only a synchronous factory result can introduce writable descendants
  // (SVG contents, component instances, native clones). A later traversal
  // must never claim another person's insertion by its current parent.
  function descendants(root, register) {
    const stack = [root]
    let count = 0
    while (stack.length) {
      const parent = stack.pop()
      const children = parent.children || []
      guard(count + children.length <= 10000)
      count += children.length
      for (const child of children) {
        if (child.removed || child.parent?.id !== parent.id) throw Error('draft-changed')
        if (!ids.has(child.id) && register) retain(next--, child, 'draft')
        if (handles.get(ids.get(child.id))?.role !== 'draft') throw Error('draft-changed')
        stack.push(child)
      }
    }
  }
  function get(id, roles) {
    const entry = handles.get(id)
    if (!entry || !roles.includes(entry.role)) throw Error('protected-reference')
    if (entry.role === 'draft') {
      // A handle moved by a collaborator cannot confer access outside the draft.
      let n = entry.node, depth = 0
      while (n && n.type !== 'PAGE') {
        guard(!n.removed && ++depth < 10000)
        if (handles.get(ids.get(n.id))?.role !== 'draft') throw Error('wrong-draft')
        n = n.parent
      }
      if (!n || n.id !== page.id) throw Error('wrong-draft')
    }
    return entry
  }
  function ref(value, ...roles) {
    guard(value && Object.keys(value).length === 1 && Number.isInteger(value.$node))
    return get(value.$node, roles).node
  }
  function bytes(value) {
    guard(Array.isArray(value?.$bytes) && value.$bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255))
    return new Uint8Array(value.$bytes)
  }
  function make(id, key, args) {
    guard(id === ++serial && serial <= 10000 && Array.isArray(args))
    let node
    if (factories.has(key)) node = api[key](...args)
    else if (key === 'createImage') return retain(id, api.createImage(bytes(args[0])), 'image')
    else if (key === 'cloneIn') {
      const source = typeof args[1] === 'string' ? args[1] : ref(args[1], 'source')
      node = api.cloneIn(ref(args[0], 'page','draft'), source)
    } else if (combinations.has(key)) {
      const [items, dest, ...rest] = args
      const inputs = items.map(item => ref(item, 'draft'))
      for (const input of inputs) descendants(input, false)
      node = api[key](inputs, ref(dest, 'page','draft'), ...rest)
    } else if (key === 'createInstance' || key === 'clone') {
      const target = key === 'clone' ? ref(args[0], 'draft') : ref(args[0], 'draft','source')
      if (key === 'createInstance') guard(target.type === 'COMPONENT')
      if (handles.get(ids.get(target.id)).role === 'draft') descendants(target, false)
      node = target[key]()
      // Native instances start on the active page. Move them before yielding.
      if (key === 'createInstance' && node.parent?.id !== page.id) page.appendChild(node)
    } else throw Error('invalid-task')
    retain(id, node, 'draft')
    get(id, ['draft'])
    descendants(node, true)
  }
  function encode(value) {
    if (typeof value === 'symbol') return { $mixed:true }
    if (value instanceof Uint8Array) return { $bytes:Array.from(value) }
    return value
  }
  async function batch(ops) {
    guard(Array.isArray(ops) && ops.length && ops.length <= 256)
    let value
    for (const op of ops) {
      guard(Array.isArray(op) && op.length === 4)
      const [kind,id,key,args] = op
      guard(Number.isInteger(id) && typeof key === 'string')
      value = undefined
      if (kind === 'make') { make(id, key, args); continue }
      if (kind === 'api' || kind === 'util') {
        guard(id === 0 && Array.isArray(args))
        if (kind === 'util') {
          guard(['rgb','rgba','solidPaint'].includes(key))
          value = api.util[key](...args)
        } else if (key === 'getNodeByIdAsync') {
          if (!api.sourceIds.includes(args[0])) throw Error('protected-reference')
          value = reference(await api.getNodeByIdAsync(args[0]), 'source')
        } else if (key === 'loadFontAsync') {
          try { await api.loadFontAsync(...args) }
          catch { check(); return { error:'font-unavailable' } }
        } else if (key === 'listAvailableFontsAsync') value = await api.listAvailableFontsAsync()
        else if (key === 'getImageByHash') value = reference(api.getImageByHash(args[0]), 'image')
        else if (key === 'base64Decode') value = api.base64Decode(args[0])
        else if (key === 'base64Encode') value = api.base64Encode(bytes(args[0]))
        else throw Error('invalid-task')
        check()
        continue
      }
      const { node, role } = get(id, ['page','draft','source','ancestor','image'])
      if (role === 'image') {
        if (kind === 'get' && key === 'hash') value = node.hash
        else {
          guard(kind === 'call' && ['getBytesAsync','getSizeAsync'].includes(key))
          value = await node[key]()
          check()
        }
      } else if (kind === 'get') {
        if (key === 'children') value = node.children?.map(n => {
          if (role === 'source') return reference(n, 'source')
          const child = ids.get(n.id)
          if (role === 'ancestor') {
            // Keep indices for path verification without exposing siblings.
            return ['source','ancestor'].includes(handles.get(child)?.role) ? describe(child) : null
          }
          if (handles.get(child)?.role !== 'draft') throw Error('draft-changed')
          return describe(child)
        })
        else if (key === 'parent') {
          const parent = node.parent
          value = role === 'source' || role === 'ancestor' ? reference(parent, 'ancestor')
            : parent && ids.has(parent.id) ? describe(ids.get(parent.id)) : null
        } else {
          guard(role === 'ancestor' ? ancestry.has(key) : properties.has(key) || readable.has(key))
          value = node[key]
        }
      } else if (kind === 'set') {
        if (role !== 'draft') throw Error('protected-reference')
        guard(properties.has(key))
        // A move or layout change also affects the node's entire subtree.
        descendants(node, false)
        node[key] = args
      } else if (kind === 'call' && Array.isArray(args)) {
        if (key === 'appendChild' || key === 'insertChild') {
          guard(role === 'page' || role === 'draft')
          const child = ref(args[args.length - 1], 'draft')
          descendants(child, false)
          if (key === 'appendChild') node.appendChild(child)
          else node.insertChild(args[0], child)
        } else if (reads.has(key) && role === 'draft') value = node[key](...args)
        else {
          if (role !== 'draft') throw Error('protected-reference')
          guard(mutations.has(key))
          descendants(node, false)
          if (key === 'setVectorNetworkAsync') { await node[key](...args); check() }
          else {
            node[key](...args)
            if (key === 'setProperties') descendants(node, true)
          }
        }
      } else throw Error('invalid-task')
    }
    return { value:encode(value) }
  }
  let response = null
  for (let seq = 0; ; seq++) {
    check()
    const reply = await exchange({ seq, response })
    check()
    if (reply.seq !== seq) throw Error('invalid-task')
    if (reply.frames) {
      descendants(page, false)
      return reply.frames.map(id => get(id, ['draft']).node)
    }
    response = await batch(reply.ops)
  }
}
