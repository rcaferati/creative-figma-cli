// A trusted recipe. The host passes a fresh review page and can recheck its
// authorization after asynchronous work. Keep the function self-contained
// so the launcher can stage its source with the development plugin.
export async function posters(figma, page, options, check) {
  options = options || {}
  const verify = () => { if (check) check() }
  if (!page || page.type !== 'PAGE' || page.children.length) throw Error('expected-empty-review-page')

  // Resolve the dependency and every font before touching the page. Font
  // availability and arrival order must never determine the stacking order.
  let component
  let sourceLabel
  if (options.componentId) {
    component = await figma.getNodeByIdAsync(options.componentId)
    verify()
    if (!component || component.type !== 'COMPONENT') throw Error('missing-observatory-mark')
    sourceLabel = component.children.find(n => n.type === 'TEXT')
    if (!sourceLabel || sourceLabel.fontName === figma.mixed || component.width > 330 ||
        component.height > 48) throw Error('incompatible-observatory-mark')
    await figma.loadFontAsync(sourceLabel.fontName)
    verify()
  }
  async function face(choices) {
    for (const choice of choices) {
      const font = { family: choice[0], style: choice[1] }
      try { await figma.loadFontAsync(font) } catch (error) { verify(); continue }
      verify()
      return font
    }
    throw Error('missing-poster-font')
  }
  const [roman, italic, sans, bold, mono] = await Promise.all([
    face([['Newsreader', 'Regular'], ['Georgia', 'Regular'], ['Inter', 'Regular']]),
    face([['Newsreader', 'Italic'], ['Georgia', 'Italic'], ['Inter', 'Italic'], ['Inter', 'Regular']]),
    face([['Inter', 'Medium'], ['Inter', 'Regular']]),
    face([['Inter', 'Bold'], ['Inter', 'Regular']]),
    face([['IBM Plex Mono', 'Medium'], ['Inter', 'Medium'], ['Inter', 'Regular']])
  ])
  verify()
  if (page.children.length || (sourceLabel && sourceLabel.removed)) throw Error('poster-input-changed')

  const cream = 'FFF0CB'
  const navy = '141D32'
  const coral = 'ED603B'
  const midnight = '082E35'
  const frost = 'E2F0D9'
  const mint = '9ACDC1'
  const citron = 'DAFC79'
  const amber = 'FFAA68'
  const copy = {
    title: 'Last Light', subtitle: 'An evening on the observatory roof',
    time: 'Saturday, 19 September · 19:30', admission: 'Free entry · 40 places',
    mark: 'North Stair Observatory'
  }

  function fill(hex) {
    if (!hex) return []
    const n = parseInt(hex, 16)
    return [{ type: 'SOLID', color: { r: (n >> 16) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 } }]
  }
  function place(parent, node, name, x, y, w, h, color) {
    parent.appendChild(node)
    node.name = name
    if (w) node.resize(w, h)
    node.x = x
    node.y = y
    node.fills = fill(color)
    return node
  }
  function box(parent, name, x, y, w, h, color) {
    return place(parent, figma.createRectangle(), name, x, y, w, h, color)
  }
  function disc(parent, name, x, y, radius, color) {
    return place(parent, figma.createEllipse(), name, x - radius, y - radius, 2 * radius, 2 * radius, color)
  }
  function orbit(parent, name, x, y, radius, color, weight) {
    const n = disc(parent, name, x, y, radius, null)
    n.strokes = fill(color)
    n.strokeWeight = weight
    return n
  }
  function flare(parent, name, x, y, radius, color) {
    const n = place(parent, figma.createStar(), name, x - radius, y - radius, 2 * radius, 2 * radius, color)
    n.pointCount = 4
    n.innerRadius = 0.23
    return n
  }
  // A rotated rectangle is an editable, constant-width stroke, even at
  // high magnification. The coordinates below describe its centre line.
  function stroke(parent, name, a, b, weight, color) {
    const dx = b[0] - a[0], dy = b[1] - a[1]
    const length = Math.sqrt(dx * dx + dy * dy)
    const node = box(parent, name, 0, 0, length, weight, color)
    node.rotation = -Math.atan2(dy, dx) * 180 / Math.PI
    node.x = a[0] + dy * weight / (2 * length)
    node.y = a[1] - dx * weight / (2 * length)
    return node
  }
  function label(parent, name, value, font, size, x, cy, maxWidth, color, tracking, align) {
    const n = place(parent, figma.createText(), name, 0, 0, 0, 0, color)
    n.fontName = font
    n.fontSize = size
    n.textAutoResize = 'WIDTH_AND_HEIGHT'
    n.letterSpacing = { unit: 'PERCENT', value: tracking || 0 }
    n.characters = value
    if (n.width > maxWidth) n.fontSize = size * maxWidth / n.width
    n.x = x - (align === 'end' ? n.width : align === 'center' ? n.width / 2 : 0)
    n.y = cy - n.height / 2
    return n
  }
  if (!component) {
    component = place(page, figma.createComponent(), 'Observatory mark', 1700, 0, 265, 36, null)
    component.clipsContent = false
    label(component, 'Name', 'North Stair', sans, 18, 38, 18, 222, navy, -3)
    flare(component, 'North star', 13, 19, 13, navy)
    flare(component, 'Companion', 25, 7, 4, navy)
  }
  function header(parent, ink, folio) {
    const mark = component.createInstance()
    parent.appendChild(mark)
    mark.name = 'Observatory mark'
    mark.x = 44
    mark.y = 46 - mark.height / 2
    const text = mark.children.find(n => n.type === 'TEXT')
    text.characters = copy.mark
    for (const node of mark.children) {
      if (node.type === 'TEXT' || node.type === 'STAR') node.fills = fill(ink)
    }
    label(parent, 'Folio', folio, mono, 14, 676, 46, 240, ink, 7, 'end')
    box(parent, 'Masthead rule', 44, 79, 632, 1, ink)
  }
  function footer(parent, ink, highlight, rule) {
    box(parent, 'Horizon', 44, 865, 632, 1, rule)
    label(parent, 'Time', copy.time, sans, 19, 44, 907, 375, ink, -1.5)
    label(parent, 'Admission', copy.admission, sans, 19, 676, 907, 235, highlight, -1.5, 'end')
  }

  function cover(p) {
    // Cut-paper dusk. A stack of diminishing contours runs around the
    // lunar edge. The last stair meets the lip of the observatory roof.
    disc(p, 'Cropped moon', 585, 280, 407, cream)
    for (let i = 0; i < 6; i++) {
      orbit(p, 'Lunar contour ' + (i + 1), 585, 280, 415 + i * (5 + i), cream, 1.3 - i * 0.11)
    }
    header(p, navy, 'SEPTEMBER   /   19')
    const t = place(p, figma.createText(), 'Title', 34, 128, 0, 0, navy)
    t.fontName = roman
    t.textAutoResize = 'WIDTH_AND_HEIGHT'
    t.fontSize = 278
    t.letterSpacing = { unit: 'PERCENT', value: -6 }
    t.characters = copy.title.replace(' ', '\n')
    t.setRangeFontName(5, 10, italic)
    if (t.width > 580) t.fontSize = 278 * 580 / t.width
    t.lineHeight = { unit: 'PIXELS', value: 214 }
    flare(p, 'Evening star', 601, 214, 49, coral)
    flare(p, 'Neighbor', 645, 165, 9, navy)
    disc(p, 'Companion', 554, 251, 4, navy)

    box(p, 'Terrace', 0, 783, 720, 177, navy)
    for (let i = 0; i < 13; i++) {
      const h = (i + 1) * 7
      box(p, 'Stair ' + (i + 1), 128 + 28 * i, 783 - h, 28, h + 1, navy)
    }
    box(p, 'Roof', 492, 692, 228, 92, navy)
    disc(p, 'Observatory dome', 578, 675, 57, navy)
    box(p, 'Drum', 521, 675, 114, 18, navy)
    box(p, 'Balcony', 514, 671, 128, 6, navy)
    box(p, 'Dome seam', 521, 668, 114, 2, coral)
    stroke(p, 'Telescope', [554, 655], [502, 608], 11, navy)
    stroke(p, 'Lens hood', [511, 616], [498, 604], 17, navy)
    for (let i = 0; i < 3; i++) {
      box(p, 'Window ' + (i + 1), 537 + 13 * i, 680, 5, 7, cream)
    }
    label(p, 'Subtitle', copy.subtitle, roman, 38, 44, 827, 632, cream, -2)
    footer(p, cream, 'FF9F75', '6B6870')
  }

  function chart(p) {
    // An illustrative planisphere. East is on the left when facing north
    // with the chart held overhead. Every star and division remains editable.
    header(p, frost, 'ROOFTOP   /   FIELD CHART')
    const cx = 360, cy = 377
    function polar(deg, radius) {
      const angle = deg * Math.PI / 180
      return [cx + radius * Math.sin(angle), cy - radius * Math.cos(angle)]
    }
    disc(p, 'Night field', cx, cy, 244, '0F3B43')
    for (const r of [61, 122, 183, 244, 263]) {
      orbit(p, 'Altitude ring ' + r, cx, cy, r, r < 244 ? '376165' : mint, r === 244 ? 1.4 : 0.8)
    }
    for (let i = 0; i < 6; i++) {
      stroke(p, 'Meridian ' + i, polar(30 * i, 244), polar(30 * i + 180, 244), 0.8, '376165')
    }
    for (let i = 0; i < 36; i++) {
      const major = i % 3 === 0
      stroke(p, 'Azimuth ' + (i * 10), polar(10 * i, major ? 244 : 254), polar(10 * i, 263),
        major ? 1.6 : 1, major ? citron : mint)
    }
    for (let i = 0; i < 4; i++) {
      const pos = polar(90 * i, 280)
      label(p, 'Direction', 'NWSE'[i], mono, 15, pos[0], pos[1], 28, citron, 0, 'center')
    }
    // Distribute very small points over the dome in a deterministic spiral.
    for (let i = 1; i <= 41; i++) {
      const point = polar(i * 137.508, Math.sqrt(i / 41) * 232)
      disc(p, 'Field star ' + i, point[0], point[1], 1.1 + (i % 4) * 0.35, i % 3 ? mint : frost)
    }
    const stars = [
      [157, 431], [216, 409], [252, 329], [238, 271], [287, 203],
      [371, 249], [425, 315], [524, 286], [565, 359], [514, 401],
      [446, 407], [380, 495], [342, 539], [273, 514], [298, 449]
    ]
    const paths = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 6], [2, 6], [1, 14, 13, 12, 11, 14], [11, 10]]
    let index = 0
    for (const path of paths) {
      for (let i = 1; i < path.length; i++) {
        stroke(p, 'Guide line ' + ++index, stars[path[i - 1]], stars[path[i]], 1.45, 'ACD7BD')
      }
    }
    for (let i = 0; i < stars.length; i++) {
      const x = stars[i][0], y = stars[i][1]
      if (i === 2 || i === 6 || i === 11) {
        orbit(p, 'Guide halo ' + i, x, y, 23, '719887', 0.9)
        flare(p, 'Guide star ' + i, x, y, 19, citron)
      } else disc(p, 'Star ' + i, x, y, 3.2 + (i % 3), frost)
    }
    disc(p, 'Moon', 451, 503, 28, amber)
    disc(p, 'Shadow', 462, 494, 26, '0F3B43')
    label(p, 'Title', copy.title, bold, 113, 37, 735, 485, citron, -7)
    box(p, 'Legend divider', 539, 694, 1, 87, '5A8279')
    flare(p, 'Legend · Guide star', 566, 706, 9, citron)
    disc(p, 'Legend · Star', 566, 737, 4, frost)
    disc(p, 'Legend · Moon', 566, 768, 7, amber)
    for (let i = 0; i < 3; i++) {
      label(p, 'Key ' + i, ['GUIDE STAR', 'STAR', 'MOON'][i], mono, 13, 585, 706 + 31 * i, 91, frost, 4)
    }
    label(p, 'Subtitle', copy.subtitle, sans, 24, 44, 824, 632, frost, -2)
    footer(p, frost, citron, mint)
  }

  const frames = []
  for (const i of options.reverse === true ? [1, 0] : [0, 1]) {
    const frame = place(page, figma.createFrame(), i ? 'B · The chart' : 'A · The cover',
      800 * i, 0, 720, 960, i ? midnight : coral)
    frame.clipsContent = true
    if (i) chart(frame)
    else cover(frame)
    frames[i] = frame
  }
  return frames
}
