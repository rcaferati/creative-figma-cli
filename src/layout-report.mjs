import { editValue } from './layout-plan.mjs'

// Reuse the ordered wire acknowledgment for live and journal checks.
export function expectedRevision(edit) {
  const ack = ({ node, property, value }) => ({ node, property, value })
  return Array.isArray(edit) ? { edits: edit.map(ack) } : ack(edit)
}

// These labels describe observed values. They cannot establish causality,
// confirm that an API ran, or authorize finishing the remaining assignments.
export function assignmentStates(edits, data) {
  const byId = new Map(data.frames.flatMap(f => f.layers.map(n => [n.id, n])))
  return edits.map(({ frame, node, path, type, property, before, value }) => {
    const layer = byId.get(node)
    const same = layer?.type === type && path[0] === node && path.at(-1) === frame &&
      path.slice(1).every((id, i) => byId.get(path[i])?.parentId === id)
    const state = !same ? 'ambiguous' : editValue(layer, property) === value ? 'applied' :
      editValue(layer, property) === before ? 'untouched' : 'ambiguous'
    return { frame, node, property, state }
  })
}

const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

// Only local, native Figma exports. No scripts, embedded document markup,
// network resources or approximations of what the design should look like.
export function comparisonHTML(edits, data, comparisons) {
  const sections = comparisons.map(({ frame, regions, pixels }) => {
    const i = data.frames.findIndex(f => f.id === frame)
    const { name, width, height } = data.frames[i]
    const panels = ['before','after'].map(phase => {
      const boxes = regions.filter(r => r.phase === phase).map(({ x, y, width, height, node }) =>
        `<rect x="${x}" y="${y}" width="${width}" height="${height}"><title>${escape(node)}</title></rect>`).join('')
      const file = (phase === 'before' ? '../before/' : '') + 'frame-' + (i + 1) + '.png'
      return `<figure><figcaption>${phase}</figcaption><a href="${file}"><img alt="${phase}" src="${file}">
        <svg aria-hidden="true" viewBox="0 0 ${width} ${height}">${boxes}</svg></a></figure>`
    }).join('')
    const rows = edits.filter(e => e.frame === frame).map(e =>
      '<tr>' + [e.node, e.name, e.property, e.before, e.value].map(v =>
        '<td><bdi>' + escape(v) + '</bdi></td>').join('') + '</tr>').join('')
    return `<section><h2>${escape(name)} · ${escape(frame)}</h2>
      <p>${pixels.changedPixels} pixels changed · ${pixels.outsidePixels} outside expected regions</p>
      <div>${panels}</div><table><thead><tr><th>Layer ID<th>Name<th>Property<th>Before<th>After</tr></thead>
      <tbody>${rows}</tbody></table></section>`
  }).join('')
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'">
<title>Creative Figma · Layout comparison</title><style>
body{margin:3vw auto;width:94%;background:#fbfaf6;color:#202e37;font:16px/1.5 system-ui}
h1,h2{font:normal clamp(26px,3vw,52px) Georgia,serif;margin:12px 0}h2{font-size:26px}
section{margin:24px 0;border-top:1px solid}div{display:grid;grid-template-columns:1fr 1fr;gap:1.5vw}
figure{margin:0}figcaption,th{font-size:12px;text-transform:uppercase;letter-spacing:.09em;padding:8px 0}
a{position:relative;display:block}img,svg{width:100%;display:block}svg{position:absolute;inset:0;height:100%;display:none}
input:checked ~ section svg{display:block}rect{fill:#16a89b11;stroke:#078479;stroke-width:1.5}
table{width:100%;border-collapse:collapse;margin:24px 0;text-align:left;font-variant-numeric:tabular-nums}
td,th{border-bottom:1px solid #ccc;padding:8px;overflow-wrap:anywhere}td{white-space:pre-wrap}
@media(max-width:720px){div{grid-template-columns:1fr}td,th{font-size:12px;padding:4px}}
</style><main><h1>Layout comparison</h1><p>Open either image for its full-size Figma export.</p>
<input id="regions" type="checkbox"> <label for="regions">Show expected regions</label>${sections}</main></html>`
}
