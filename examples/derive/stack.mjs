// A starting point for unrotated sections. The surrounding design, spacing
// and choice of native pieces belong to the recipe.
export async function stack(api, page, options, check) {
  const margin = 32
  const gap = 24
  const sources = []
  for (const id of api.sourceIds) {
    const source = await api.getNodeByIdAsync(id)
    check()
    sources.push(source)
  }
  const width = Math.max(...sources.map(source => source.width))
  const height = sources.reduce((sum, source) => sum + source.height, 0) + (sources.length - 1) * gap
  const frame = api.createFrame()
  frame.name = 'Collected sections'
  frame.resize(Math.ceil(width + 2 * margin), Math.ceil(height + 2 * margin))
  let y = margin
  for (const source of sources) {
    const copy = api.cloneIn(frame, source)
    copy.x = margin
    copy.y = y
    y += copy.height + gap
  }
  return [frame]
}
