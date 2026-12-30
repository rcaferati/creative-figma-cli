import { createHash } from 'node:crypto'
import { createInflate, inflateSync, crc32 } from 'node:zlib'
import { Worker, workerData, MessageChannel, receiveMessageOnPort } from 'node:worker_threads'

const small = 8 * 1024 * 1024
const limit = 256 * 1024 * 1024
const unavailable = (message, code = 'render-unavailable') => Object.assign(new Error(message), { code })

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function paeth(left, above, corner) {
  const p = left + above - corner
  const a = Math.abs(p - left)
  const b = Math.abs(p - above)
  const c = Math.abs(p - corner)
  if (a <= b && a <= c) return left
  return b <= c ? above : corner
}

// The receipt verifier checks the chunk envelope and CRCs. Decode only the
// supported single-image sample formats. No palette or profile conversion.
function image(png) {
  check(Buffer.isBuffer(png) && png.length >= 45 && png.length <= 12 * 1024 * 1024 &&
    png.toString('hex', 0, 8) === '89504e470d0a1a0a' &&
    png.readUInt32BE(8) === 13 && png.toString('latin1', 12, 16) === 'IHDR', 'Invalid PNG')
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  check(png[24] === 8 && (png[25] === 2 || png[25] === 6) &&
    !png[26] && !png[27] && !png[28], 'Unsupported PNG format')
  const channels = png[25] === 6 ? 4 : 3
  const stride = width * channels + 1
  const size = stride * height
  if (!width || !height || size > limit || width > 65536 || height > 65536) {
    throw unavailable('Invalid or oversized PNG dimensions', 'render-limit')
  }

  // A single bounded buffer also limits storage for fragmented IDAT streams.
  const compressed = Buffer.allocUnsafe(png.length)
  const color = []
  let used = 0
  let ended = false
  for (let pos = 33; pos + 12 <= png.length;) {
    const length = png.readUInt32BE(pos)
    const kind = png.toString('latin1', pos + 4, pos + 8)
    const end = pos + 12 + length
    check(end <= png.length, 'Truncated PNG chunk')
    if (['iCCP', 'gAMA', 'sRGB', 'cHRM', 'cICP', 'mDCV', 'cLLI', 'sBIT'].includes(kind)) {
      color.push(png.subarray(pos, end).toString('base64'))
    }
    if (kind === 'IDAT') used += png.copy(compressed, used, pos + 8, end - 4)
    else if (kind === 'IEND') {
      ended = !length && end === png.length
      break
    } else {
      check(kind !== 'tRNS' && kind !== 'acTL' && kind !== 'fcTL' && kind !== 'fdAT' &&
        (kind === 'PLTE' || /^[a-z]/.test(kind)), 'Unsupported PNG chunk')
    }
    pos = end
  }
  check(ended && used, 'Incomplete PNG')
  checkChunks(png)
  return { width, height, stride, channels, size, color:color.join(','), compressed:compressed.subarray(0, used) }
}

function restore(pixels, row, stride, channels) {
  const filter = pixels[row]
  check(filter <= 4, 'Invalid PNG scanline filter')
  if (filter === 0) return
  for (let i = row + 1; i < row + stride; i++) {
    const left = i > row + channels ? pixels[i - channels] : 0
    const above = row ? pixels[i - stride] : 0
    const corner = row && i > row + channels ? pixels[i - stride - channels] : 0
    if (filter === 1) pixels[i] += left
    else if (filter === 2) pixels[i] += above
    else if (filter === 3) pixels[i] += (left + above) >> 1
    else pixels[i] += paeth(left, above, corner)
  }
}

function decode(image) {
  const { size, compressed, stride, channels } = image
  const { buffer:pixels, engine } = inflateSync(compressed, { info:true, maxOutputLength:size })
  check(pixels.length === size && engine.bytesWritten === compressed.length, 'Incorrect PNG stream length')
  for (let row = 0; row < size; row += stride) restore(pixels, row, stride, channels)
  return { ...image, pixels }
}

// Journal checks are synchronous. Stream large images on a worker with
// the previous, current and following rows for edge tests. Validate the
// whole stream even after collecting the last requested sample.
async function* windows(image) {
  const { stride, channels, compressed, height } = image
  const stream = createInflate()
  const pixels = Buffer.alloc(3 * stride)
  const view = { ...image, pixels }
  let fill = 0, count = 0
  stream.end(compressed)
  try {
    for await (const chunk of stream) {
      for (let offset = 0; offset < chunk.length;) {
        check(count < height, 'Excess PNG data')
        const n = Math.min(stride - fill, chunk.length - offset)
        chunk.copy(pixels, 2 * stride + fill, offset, offset + n)
        fill += n
        offset += n
        if (fill !== stride) continue
        restore(pixels, 2 * stride, stride, channels)
        if (++count > 1) yield view
        pixels.copyWithin(0, stride)
        fill = 0
      }
    }
    check(!fill && count === height && stream.bytesWritten === compressed.length, 'Incorrect PNG stream length')
    yield view
  } finally { stream.destroy() }
}

function streamTask(task) {
  const { port1, port2 } = new MessageChannel()
  const done = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(new URL(import.meta.url), { execArgv:[], env:{},
    workerData:{ type:'png-scan', task, done, port:port2 }, transferList:[port2] })
  worker.on('error', () => {}) // Startup failure cannot produce a successful result.
  try {
    if (Atomics.wait(done, 0, 0, 30000) === 'timed-out') throw unavailable('PNG verification timed out')
    const reply = receiveMessageOnPort(port1)?.message
    if (!reply?.ok) throw unavailable('Invalid PNG stream')
    return reply.result
  } finally {
    port1.close()
    worker.terminate()
  }
}

// Hash restored rows, including the color profile and dimensions. Equal
// pixels survive PNG filter and compression changes. Never hash a crop.
function rasterHasher(a) {
  const hash = createHash('sha256').update(JSON.stringify([a.width, a.height, a.color]))
  const rgba = a.channels === 3 && Buffer.alloc(a.width * 4, 255)
  return {
    row(pixels, offset) {
      const row = pixels.subarray(offset + 1, offset + a.stride)
      if (!rgba) return hash.update(row)
      for (let i = 0, j = 0; i < row.length; i += 3, j += 4) {
        rgba[j] = row[i]; rgba[j+1] = row[i+1]; rgba[j+2] = row[i+2]
      }
      hash.update(rgba)
    },
    finish: () => hash.digest('hex')
  }
}

export function rasterDigest(png) {
  const a = image(png)
  if (a.size > small) return streamTask({ a, fingerprint:true })
  const { pixels } = decode(a)
  const hash = rasterHasher(a)
  for (let i = 0; i < a.size; i += a.stride) hash.row(pixels, i)
  return hash.finish()
}

async function scan({ a, b, regions, cells, translated, fingerprint }) {
  if (fingerprint) {
    const hash = rasterHasher(a)
    for await (const row of windows(a)) hash.row(row.pixels, a.stride)
    return hash.finish()
  }
  if (regions) {
    const samples = [await sampleRows(a, regions, 'x', 'y'), await sampleRows(b, regions, 'u', 'v')]
    return compareSamples(samples, regions)
  }
  if (!b) {
    for await (const row of windows(a)) { /* verify all scanlines */ }
    return true
  }
  const other = windows(b)
  const comparison = counter(a, cells, translated)
  let row = 0
  try {
    for await (const left of windows(a)) {
      const right = await other.next()
      check(!right.done, 'Incorrect PNG stream length')
      comparison.line(left, right.value, row++, 1)
    }
    check((await other.next()).done, 'Incorrect PNG stream length')
    return comparison.result()
  } finally { await other.return() }
}

if (workerData?.type === 'png-scan' && workerData.port && workerData.done instanceof Int32Array) {
  const { task, done, port } = workerData
  scan(task).then(result => port.postMessage({ ok:true, result }), () => port.postMessage({ ok:false }))
    .finally(() => { Atomics.store(done, 0, 1); Atomics.notify(done, 0); port.close() })
}

// Check that verification is possible before authorizing the change.
export function assertDecodable(png) {
  const a = image(png)
  if (a.size > small) streamTask({ a })
  else decode(a)
}

// Scale-one exports. A fractional frame-local rectangle includes every pixel
// cell it intersects. RGB samples have an implicit alpha of 255.
export function pixelDiff(before, after, region) {
  return pixelDiffRegions(before, after, [region])
}

export function pixelDiffRegions(before, after, regions) {
  return compare(before, after, regions)
}

// Only native promotions opt in, after the layer and placement proof. Keep
// the exact counts even when a translated copy passes with edge variation.
export function copyPixelDiff(before, after, frame, translated, verifiedCopy) {
  const region = { x: 0, y: 0, width: frame.width, height: frame.height }
  const ink = translated === true && verifiedCopy && roundedInk(frame, verifiedCopy)
  return compare(before, after, [region], ink ? { ink } : translated === true)
}

// Native vector paths use absolute M/L commands for straight segments.
// Never approximate a curve with its chord. Project the segment into both
// frames using the two independent bounding origins of an unrotated path.
function strokeSegments(node, other, start, end, budget) {
  if (node.type !== 'VECTOR' || node.strokeAlign !== 'CENTER' ||
      !(node.strokeWeight > 0 && node.strokeWeight <= 4) || node.dashPattern?.length ||
      node.strokes?.length !== 1 || node.strokes[0].type !== 'SOLID' || !node.strokes[0].visible ||
      !(node.strokes[0].opacity > 0) || node.fills?.length || node.vectorPaths.length !== 1) return
  const a = node.absoluteBoundingBox, b = other.absoluteBoundingBox
  if (!a || !b || a.width !== node.width || b.width !== node.width ||
      a.height !== node.height || b.height !== node.height) return
  const data = node.vectorPaths[0].data
  if (typeof data !== 'string' || data.length > 65536) return
  const coords = data.trim().split(/\s+/), lines = []
  let last, first
  for (let k = 0; k < coords.length;) {
    const op = coords[k++]
    if (op === 'C') {
      // Skip the two control points. The curve's end can start a line,
      // but no segment is ever drawn between the ends of the curve.
      if (!last || k+6 > coords.length || !coords.slice(k,k+6).map(Number).every(Number.isFinite)) return
      last = [Number(coords[k+4]),Number(coords[k+5])]
      k += 6
      continue
    }
    if (op !== 'M' && op !== 'L' && op !== 'Z') return
    const next = op === 'Z' ? first : [Number(coords[k++]),Number(coords[k++])]
    if (!next?.every(Number.isFinite) || next[0] < 0 || next[0] > node.width ||
        next[1] < 0 || next[1] > node.height) return
    if (op === 'M') first = next
    else {
      if (!last || lines.length >= budget) return
      const dx = next[0] - last[0], dy = next[1] - last[1]
      const length = Math.hypot(dx,dy)
      if (length > 0) lines.push({ x:last[0], y:last[1], dx:dx/length, dy:dy/length, length })
    }
    last = next
  }
  if (lines.length) return { lines, radius:node.strokeWeight/2,
    ax:a.x-start.x, ay:a.y-start.y, bx:b.x-end.x, by:b.y-end.y }
}

function onStroke(stroke, x, y, crossing) {
  if (!stroke) return false
  const { lines, radius, ax, ay, bx, by } = stroke
  return lines.find(line => {
    if (crossing && Math.abs(line.dx*crossing.dy - line.dy*crossing.dx) < 0.5) return false
    function crosses(u,v) {
      const along = u*line.dx + v*line.dy
      const across = Math.abs(u*line.dy - v*line.dx)
      const halo = crossing ? Math.SQRT2 : 0
      return along >= -halo && along <= line.length + halo && Math.abs(across-radius) <= Math.SQRT1_2 + halo
    }
    const u = x + 0.5 - line.x, v = y + 0.5 - line.y
    return crosses(u-ax,v-ay) && crosses(u-bx,v-by)
  })
}

// Native copies can move from a coarse float32 grid to a finer one. The
// complete editable tree and both sets of computed bounds must have passed
// before calling this. Only visible descendants with demonstrably rounded
// paint can explain raster differences, and only inside BOTH ink boxes.
function roundedInk(source, copy) {
  const start = source.layers[0], end = copy.layers[0]
  const axes = [['x', 'width'], ['y', 'height']].filter(([k]) =>
    start[k] !== end[k] && Math.max(Math.abs(start[k]), Math.abs(end[k])) >= 4096)
  if (!axes.length) return
  const visible = new Set([start.id])
  const boxes = []
  const unrotated = new Set([start.id])
  let budget = 4096
  for (let i = 1; i < source.layers.length; i++) {
    const node = source.layers[i]
    if (!visible.has(node.parentId) || !node.visible || !(node.opacity > 0) || node.isMask) continue
    visible.add(node.id)
    const m = node.relativeTransform
    if (unrotated.has(node.parentId) && m?.[0]?.[0] === 1 && m[1]?.[1] === 1 &&
        !m[0][1] && !m[1][0]) unrotated.add(node.id)
    if (!['VECTOR','TEXT','RECTANGLE','ELLIPSE','LINE'].includes(node.type) ||
        node.effects?.length !== 0 || (node.type === 'VECTOR' && !node.vectorPaths?.length) ||
        ![node.fills, node.strokes].some(paints =>
          Array.isArray(paints) && paints.some(f => f.type === 'SOLID' && f.visible && f.opacity > 0))) continue
    const a = node.absoluteRenderBounds, b = copy.layers[i].absoluteRenderBounds
    if (!a || !b || a.width * a.height > source.width * source.height / 2) continue
    const drift = axes.some(([k, size]) => {
      const offset = (a[k] - start[k]) - (b[k] - end[k])
      const distance = Math.max(Math.abs(offset), Math.abs(offset + a[size] - b[size]))
      return distance > 0 && distance <= 1 / 256
    })
    if (!drift) continue
    const x = a.x - start.x, y = a.y - start.y, u = b.x - end.x, v = b.y - end.y
    const stroke = budget > 0 && unrotated.has(node.id) &&
      strokeSegments(node, copy.layers[i], start, end, budget)
    if (stroke) budget -= stroke.lines.length
    const wash = node.type === 'RECTANGLE' && unrotated.has(node.id) && node.cornerRadius === 0 &&
      !node.strokes?.length && node.fills?.length === 1 && node.fills[0].opacity === 1 &&
      node.fills[0].blendMode === 'NORMAL' && ['NORMAL','PASS_THROUGH'].includes(node.blendMode) &&
      node.opacity >= 0.5 && node.opacity <= 0.8
    boxes.push({ stroke, vector:node.type === 'VECTOR', transmission:wash && 1-node.opacity,
      left:Math.max(x,u), top:Math.max(y,v),
      right:Math.min(x + a.width,u + b.width), bottom:Math.min(y + a.height,v + b.height) })
  }
  if (boxes.length) return boxes
}

// A line may cover adjacent samples. Require contrast in both exports
// and independent geometric support for intersections and dimmed edges.
function thinEdge(a, b, x, y, i, j, boxes) {
  if (alpha(a,i) !== 255 || alpha(b,j) !== 255 || !x || !y || x+1 >= a.width || y+1 >= a.height) return
  const delta = [0,1,2].map(k => Math.abs(a.pixels[i+k] - b.pixels[j+k]))
  const peak = Math.max(...delta)
  let adjacent = 0, contrast = 0, supported = false, paired = false, mask = 0
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue
    const p = i + dy*a.stride + dx*a.channels, q = j + dy*b.stride + dx*b.channels
    if (alpha(a,p) !== 255 || alpha(b,q) !== 255) continue
    const edge = delta.map((_,k) => Math.min(Math.abs(a.pixels[i+k] - a.pixels[p+k]),
      Math.abs(b.pixels[j+k] - b.pixels[q+k])))
    const strength = Math.max(...edge.map((v,k) => delta[k] ? v : 0))
    const channels = edge.every((d,k) => d >= delta[k])
    if (delta.some((_,k) => a.pixels[p+k] !== b.pixels[q+k])) {
      if (++adjacent > 6) return
      if (channels && strength >= Math.max(24,1.5*peak)) paired = true
      mask |= 1 << ((dy+1)*3 + dx+1)
    } else {
      contrast = Math.max(contrast, strength)
      if (channels) supported = true
    }
  }
  // The four possible 2x2 squares containing the centre of a 3x3 grid.
  const dense = adjacent > 4 || [0b000001011,0b000100110,0b011001000,0b110100000]
    .some(bits => (mask & bits) === bits)
  const local = boxes.filter(r => x+1 > r.left && x < r.right && y+1 > r.top && y < r.bottom)
  if (!local.length) return
  const path = local.find(r => onStroke(r.stroke,x,y))
  if (adjacent > 2 && !path) return
  if (dense) {
    // Intersections must have a second, nonparallel segment on the
    // same pixel or its one-pixel halo, in both registered frames.
    const first = onStroke(path.stroke,x,y)
    if (!boxes.some(r => r.stroke && r !== path && onStroke(r.stroke,x,y,first))) return
  }
  if (!supported || contrast < Math.max(24,1.5*peak)) {
    // A translucent wash attenuates both contrast and raster differences.
    // It must lie above the shifted vector and cover the full sample halo.
    const dimmed = supported && peak <= 8 && local.some((r,k) =>
      r.transmission && x-1 >= r.left && x+2 <= r.right && y-1 >= r.top && y+2 <= r.bottom &&
      peak <= 24*r.transmission && contrast >= Math.max(12*r.transmission,1.25*peak) &&
      local.slice(0,k).some(prior => prior.vector))
    // On a proven stroke, both ends of the same contrast pair can shift.
    if (!dimmed && !(path && paired && contrast > 0)) return
  }
  return { path:!!path, diagonal:adjacent > 2 }
}

const alpha = (image, i) => image.channels === 4 ? image.pixels[i + 3] : 255

// Look for a stable, high-contrast neighbour along an axis in BOTH exports.
// The changed channels have to participate in that edge. A one-channel
// colour spot near an edge in a different channel is still a mismatch.
function edgeSample(a, b, { x, y, i, j }) {
  if (alpha(a, i) !== 255 || alpha(b, j) !== 255) return false
  const delta = [0, 1, 2].map(k => Math.abs(a.pixels[i + k] - b.pixels[j + k]))
  const strongest = delta.indexOf(Math.max(...delta))
  function edge(u, v) {
    if (alpha(a, u) !== 255 || alpha(b, v) !== 255) return false
    return delta.every((change, k) => {
      const neighbour = a.pixels[u + k]
      const contrast = Math.min(Math.abs(a.pixels[i + k] - neighbour), Math.abs(b.pixels[j + k] - neighbour))
      return neighbour === b.pixels[v + k] && contrast >= (k === strongest ? 48 : 2 * change)
    })
  }
  return (x > 0 && edge(i - a.channels, j - b.channels)) ||
    (x + 1 < a.width && edge(i + a.channels, j + b.channels)) ||
    (y > 0 && edge(i - a.stride, j - b.stride)) ||
    (y + 1 < a.height && edge(i + a.stride, j + b.stride))
}

function compare(before, after, regions, translated) {
  check(Array.isArray(regions) && regions.length, 'Invalid comparison region')
  const cells = Array.from(regions, region => {
    const { x, y, width, height } = region ?? {}
    check([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 &&
      Number.isFinite(x + width) && Number.isFinite(y + height), 'Invalid comparison region')
    return { left: Math.floor(x), top: Math.floor(y), right: Math.ceil(x + width), bottom: Math.ceil(y + height) }
  }).sort((a, b) => a.left - b.left)
  const a = image(before)
  // Byte identity still requires a complete decode. Avoid inflating and
  // comparing the same large export twice while the host is busy.
  if (Buffer.isBuffer(after) && before.equals(after)) {
    if (a.size > small) streamTask({ a })
    else decode(a)
    return counter(a, cells, translated).result()
  }
  const b = image(after)
  const left = a.size <= small && decode(a)
  const right = b.size <= small && decode(b)
  check(a.color === b.color, 'PNG color profiles differ')
  check(a.width === b.width && a.height === b.height, 'PNG dimensions differ')
  if (!left || !right) return streamTask({ a,b,cells,translated })
  const comparison = counter(a, cells, translated)
  for (let row = 0; row < a.height; row++) comparison.line(left, right, row, row)
  return comparison.result()
}

function counter(a, cells, translated) {
  const totalPixels = a.width * a.height
  const pixelLimit = Math.min(64, Math.floor(totalPixels / 100000))
  const ink = translated?.ink
  const traceLimit = ink ? Math.min(512, Math.floor(totalPixels / 4096)) : 0
  const strokeLimit = Math.min(2048, Math.floor(totalPixels / 1024))
  let trace = traceLimit > 0, coverage = 0, pathPixels = 0, pathCoverage = 0, diagonal = false
  const points = []
  let maxChannelDelta = 0
  let changedPixels = 0, outsidePixels = 0
  let minX = a.width, minY = a.height, maxX = -1, maxY = -1
  function line(a,b,row,offset) {
    let cursor = 0
    let i = offset * a.stride + 1, j = offset * b.stride + 1
    for (let col = 0; col < a.width; col++, i += a.channels, j += b.channels) {
      if (a.pixels[i] === b.pixels[j] && a.pixels[i + 1] === b.pixels[j + 1] &&
        a.pixels[i + 2] === b.pixels[j + 2] &&
        alpha(a, i) === alpha(b, j)) continue
      changedPixels++
      if (translated !== undefined) {
        maxChannelDelta = Math.max(maxChannelDelta, Math.abs(a.pixels[i] - b.pixels[j]),
          Math.abs(a.pixels[i + 1] - b.pixels[j + 1]), Math.abs(a.pixels[i + 2] - b.pixels[j + 2]),
          Math.abs(alpha(a, i) - alpha(b, j)))
        if (trace) {
          const amount = Math.max(Math.abs(a.pixels[i] - b.pixels[j]), Math.abs(a.pixels[i+1] - b.pixels[j+1]),
            Math.abs(a.pixels[i+2] - b.pixels[j+2]))
          coverage += amount
          const edge = changedPixels <= strokeLimit && maxChannelDelta <= 32 && coverage <= totalPixels / 64 &&
            thinEdge(a,b,col,row,i,j,ink)
          if (edge?.path) { pathPixels++; pathCoverage += amount }
          if (edge?.diagonal) diagonal = true
          // Each extra sample must lie on a proven segment. Unexplained
          // differences cannot borrow a longer line's allowance.
          trace = !!edge &&
            changedPixels - pathPixels <= traceLimit && coverage - pathCoverage <= totalPixels / 256
        }
        if (changedPixels <= pixelLimit) points.push({ x:col, y:row, edge:edgeSample(a,b,{ x:col, y:row, i,j }) })
      }
      // Scan the union in x order. Never authorize the gap between two
      // targets, or between a layer's previous and new positions.
      while (cursor < cells.length && (row < cells[cursor].top ||
        row >= cells[cursor].bottom || col >= cells[cursor].right)) cursor++
      if (cursor === cells.length || col < cells[cursor].left) outsidePixels++
      minX = Math.min(minX, col)
      maxX = Math.max(maxX, col)
      minY = Math.min(minY, row)
      maxY = Math.max(maxY, row)
    }
  }
  function result() {
    const bounds = changedPixels
      ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null
    const result = { changedPixels, outsidePixels, bounds }
    if (translated !== undefined && changedPixels) {
      // At most ten samples per million, capped per frame. Each 3x3
      // neighbourhood may contain a changed point and at most one partner.
      const bounded = translated && !outsidePixels && changedPixels <= pixelLimit && maxChannelDelta <= 16 &&
        points.every(p => p.edge) && isolated(points)
      // Preserve the original proof and its receipt format whenever it passes.
      const extended = diagonal || changedPixels > traceLimit || coverage > totalPixels / 256
      result.renderEvidence = !bounded && trace && !outsidePixels
        ? { classification:'bounded-edge', method:extended ? 'translated-stroke' : 'translated-ink',
          changedPixels, totalPixels, maxChannelDelta, pixelLimit:extended ? strokeLimit : traceLimit, coverage,
          ...(extended && { pathPixels, pathCoverage }) }
        : { classification: bounded ? 'bounded-edge' : 'mismatch',
          changedPixels, totalPixels, maxChannelDelta, pixelLimit }
    }
    return result
  }
  return { line, result }
}

// Compare independent exports only. Stored files and manifests still require
// exact digests. Never accept a re-encoding with a different profile or CRC.
export function sameRaster(a, b) {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((p, i) => sameRaster(p, b[i]))
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false
  if (a.equals(b)) return true
  try {
    checkChunks(a)
    checkChunks(b)
    return pixelDiff(a, b, { x: 0, y: 0, width: 1, height: 1 }).changedPixels === 0
  } catch { return false }
}

function checkChunks(png) {
  for (let offset = 8; offset < png.length;) {
    const end = offset + 8 + png.readUInt32BE(offset)
    check(end + 4 <= png.length && crc32(png.subarray(offset + 4, end)) === png.readUInt32BE(end), 'Invalid PNG CRC')
    offset = end + 4
  }
}

// Crops are collected from independently registered coordinates. Never
// align by searching for similar pixels. Keep the total sample area bounded.
function samples(image, regions) {
  return regions.map(({ width,height }) => {
    const stride = width * image.channels + 1
    return { stride, width, height, channels:image.channels, pixels:Buffer.alloc(stride * height) }
  })
}

function sampleLine(targets, regions, view, x, y, row, offset) {
  for (let k = 0; k < regions.length; k++) {
    const region = regions[k], sample = targets[k]
    const local = row - region[y]
    if (local < 0 || local >= region.height) continue
    const start = offset * view.stride + 1 + region[x] * view.channels
    view.pixels.copy(sample.pixels, local * sample.stride + 1, start, start + sample.stride - 1)
  }
}

async function sampleRows(image, regions, x, y) {
  const targets = samples(image, regions)
  let row = 0
  for await (const view of windows(image)) sampleLine(targets, regions, view, x, y, row++, 1)
  return targets
}

function sampleSmall(image, regions, x, y) {
  const view = decode(image)
  const targets = samples(image, regions)
  for (let row = 0; row < image.height; row++) sampleLine(targets, regions, view, x, y, row, row)
  return targets
}

// A crop has a much smaller budget than a full export. Only a separately
// proven layout span permits edge variation. Other ambiguous paint needs
// exact pixels. Deduplicate overlapping samples and reject clusters.
function compareSamples([before, after], regions) {
  const points = new Map()
  let maxChannelDelta = 0
  for (const [k, region] of regions.entries()) {
    const a = before[k], b = after[k]
    let visible = false, contrast = false, count = 0
    for (let y = 0; y < a.height; y++) {
      let i = y * a.stride + 1, j = y * b.stride + 1
      for (let x = 0; x < a.width; x++, i += a.channels, j += b.channels) {
        if (alpha(a,i) !== alpha(b,j)) return { reason:'render-difference' }
        if (alpha(a,i)) visible = true
        if (alpha(a,i) !== alpha(a,1)) contrast = true
        let delta = 0
        for (let c = 0; c < 3; c++) {
          if (alpha(a,i) && a.pixels[i+c] !== a.pixels[1+c]) contrast = true
          delta = Math.max(delta, Math.abs(a.pixels[i+c] - b.pixels[j+c]))
        }
        if (!delta) continue
        if (!region.provenSpan || delta > 16 || x === 0 || y === 0 || x === a.width-1 || y === a.height-1 ||
            !edgeSample(a,b,{x,y,i,j}) || ++count > 4) return { reason:'render-difference' }
        maxChannelDelta = Math.max(maxChannelDelta, delta)
        const u = region.u + x, v = region.v + y
        points.set(u + ',' + v, { x:u, y:v })
        if (points.size > 16) return { reason:'render-difference' }
      }
    }
    if (!visible || !contrast) return { reason:'render-unavailable' }
  }
  if (!isolated([...points.values()])) return { reason:'render-difference' }
  return { changedPixels:points.size, maxChannelDelta }
}

function isolated(points) {
  return points.every(p => points.filter(q => Math.abs(p.x-q.x) <= 1 && Math.abs(p.y-q.y) <= 1).length <= 2)
}

export function matchingCrops(before, after, regions, details = {}) {
  if (!regions.length || regions.length > 64) return false
  try {
    const a = image(before.png), b = image(after.png)
    if (a.color !== b.color || a.width !== before.width || a.height !== before.height ||
        b.width !== after.width || b.height !== after.height) return false
    let remaining = 2 ** 20
    for (const { x, y, u, v, width, height } of regions) {
      if (![x,y,u,v,width,height].every(Number.isSafeInteger) || Math.min(x,y,u,v) < 0 ||
          width <= 4 || height <= 4 || x + width > a.width || y + height > a.height ||
          u + width > b.width || v + height > b.height || (remaining -= width * height) < 0) return false
    }
    const result = a.size > small || b.size > small ? streamTask({ a,b,regions }) :
      compareSamples([sampleSmall(a,regions,'x','y'), sampleSmall(b,regions,'u','v')],regions)
    Object.assign(details, result)
    return !result.reason
  } catch (error) {
    details.reason = error.code === 'render-limit' ? 'render-limit' : 'render-unavailable'
    return false
  }
}
