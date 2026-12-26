// Serialized into a new QuickJS guest per write. A node is an opaque number,
// never a host object. Only the guest waits for a native layout/read barrier.
export async function recipeFacade(exchange, draw, options, sourceIds, derive) {
  const handles = new WeakMap(), nodes = new Map(), mixed = Symbol('mixed')
  const readOnly = new Map()
  let serial = 0, ops = []
  function encode(value) {
    if (handles.has(value)) return { $node:handles.get(value) }
    if (value instanceof Uint8Array) return { $bytes:Array.from(value) }
    if (Array.isArray(value)) return value.map(encode)
    return value
  }
  function decode(value) {
    if (Array.isArray(value)) return value.map(decode)
    if (value?.$node !== undefined) {
      if (value.readOnly === true) readOnly.set(value.$node, value.component === true)
      return node(value.$node)
    }
    if (value?.$bytes) return new Uint8Array(value.$bytes)
    if (value?.$mixed) return mixed
    return value
  }
  function flush() {
    if (!ops.length) return
    const input = JSON.stringify(ops)
    ops = []
    const reply = JSON.parse(exchange(input))
    if (reply.error) throw Error(reply.error)
    return decode(reply.value)
  }
  function queue(kind, id, key, args) {
    // Snapshot dictionaries at assignment, even if the recipe reuses them.
    ops.push([kind, id, key, JSON.parse(JSON.stringify(encode(args)))])
    if (ops.length >= 256) return flush()
  }
  function ask(kind, id, key, args) {
    const result = queue(kind, id, key, args)
    return ops.length ? flush() : result
  }
  function make(method, args) {
    const id = ++serial
    queue('make', id, method, args)
    return node(id)
  }
  const mutators = new Set(('appendChild insertChild resize resizeWithoutConstraints rescale remove setProperties ' +
    'setRangeFontName setRangeFontSize setRangeTextCase setRangeTextDecoration setRangeLetterSpacing setRangeLineHeight ' +
    'setRangeFills setRangeHyperlink setRangeListOptions setRangeIndentation setRangeParagraphIndent setRangeParagraphSpacing ' +
    'insertCharacters deleteCharacters').split(' '))
  const getters = new Set(('getRangeFontName getRangeFontSize getRangeAllFontNames getRangeTextCase getRangeTextDecoration ' +
    'getRangeLetterSpacing getRangeLineHeight getRangeFills getRangeHyperlink getStyledTextSegments').split(' '))
  function node(id) {
    if (nodes.has(id)) return nodes.get(id)
    const proxy = new Proxy(Object.create(null), {
      get(_, key) {
        if (key === 'then' || typeof key !== 'string') return
        // Match the existing recipe contract: protected handles expose data
        // and optionally createInstance, never clone or native mutators.
        if (readOnly.has(id)) {
          if (key === 'createInstance') return readOnly.get(id) ? () => make(key, [proxy]) : undefined
          if (key === 'clone' || mutators.has(key) || getters.has(key) ||
              ['getBytesAsync','getSizeAsync','setVectorNetworkAsync'].includes(key)) return
        }
        if (key === 'createInstance' || key === 'clone') return () => make(key, [proxy])
        if (mutators.has(key)) return (...args) => { queue('call', id, key, args) }
        if (getters.has(key)) return (...args) => ask('call', id, key, args)
        if (key === 'getBytesAsync' || key === 'getSizeAsync' || key === 'setVectorNetworkAsync') {
          return async (...args) => ask('call', id, key, args)
        }
        return ask('get', id, key, null)
      },
      set(_, key, value) {
        if (typeof key !== 'string') throw Error('invalid-property')
        queue('set', id, key, value)
        return true
      }
    })
    nodes.set(id, proxy)
    handles.set(proxy, id)
    return proxy
  }
  const api = Object.create(null)
  api.mixed = mixed
  api.sourceIds = Object.freeze(sourceIds.slice())
  for (const name of ('createFrame createComponent createRectangle createEllipse createPolygon createStar createLine ' +
    'createText createVector createSection createNodeFromSvg createSlice createTransformGroup createImage ' +
    'group union subtract intersect exclude flatten combineAsVariants').split(' ')) {
    api[name] = (...args) => make(name, args)
  }
  if (derive) api.cloneIn = (...args) => make('cloneIn', args)
  for (const name of ['getNodeByIdAsync','loadFontAsync','listAvailableFontsAsync']) {
    api[name] = async (...args) => ask('api', 0, name, args)
  }
  for (const name of ['getImageByHash','base64Decode','base64Encode']) {
    api[name] = (...args) => ask('api', 0, name, args)
  }
  api.util = Object.create(null)
  for (const name of ['rgb','rgba','solidPaint']) api.util[name] = (...args) => ask('util', 0, name, args)
  const frames = await draw(api, node(0), options, () => { flush() })
  flush()
  return frames.map(frame => handles.get(frame))
}
