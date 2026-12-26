// Serialized into the dedicated Chrome context. The callback takes a fresh
// synchronous layer snapshot. Never repeat a recipe, export, grant or edit.
export async function waitForFonts(read, {
  timeoutMs = 30000, guard = () => {}, now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  const start = now()
  const delays = [250, 500, 1000, 2000, 4000, 5000]
  let baseline, pending, attempt = 0
  // Only a missing flag on a text node may settle. Keep native typography,
  // mixed runs, layer identity, order and every other property pinned.
  const stable = layers => JSON.stringify(layers.map(layer =>
    layer.type === 'TEXT' && layer.hasMissingFont === true ? { ...layer, hasMissingFont: false } : layer))
  for (;;) {
    guard()
    const layers = read()
    const missing = layers.filter(layer => layer.type === 'TEXT' && layer.hasMissingFont === true)
    if (baseline !== undefined && (missing.some(n => !pending.has(n.id)) ||
      stable(layers) !== baseline)) throw Error('stale-baseline')
    if (!missing.length) return layers
    const waitedMs = Math.max(0, Math.floor(now() - start))
    if (waitedMs >= timeoutMs) {
      // A flag on mixed text identifies the node, not the individual face.
      // Report candidate faces only. Never copy text, layer names or errors.
      const faces = new Map()
      let truncated = false
      function add(font) {
        if (!font || typeof font.family !== 'string' || typeof font.style !== 'string') return
        const { family, style } = font
        if (!family || !style || family.length > 96 || style.length > 96 ||
          /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(family + style)) {
          truncated = true
          return
        }
        const key = JSON.stringify([family, style])
        if (faces.size >= 12 && !faces.has(key)) truncated = true
        else faces.set(key, { family, style })
      }
      for (const layer of missing) {
        add(layer.fontName)
        for (const run of layer.segments || []) add(run.fontName)
      }
      const error = Error('browser-font-unavailable')
      error.missingFonts = { layers: new Set(missing.map(n => n.id)).size,
        faces: [...faces.values()], truncated, waitedMs }
      throw error
    }
    if (baseline === undefined) baseline = stable(layers)
    pending = new Set(missing.map(n => n.id))
    await sleep(Math.min(timeoutMs - waitedMs, delays[Math.min(attempt++, delays.length - 1)]))
  }
}
