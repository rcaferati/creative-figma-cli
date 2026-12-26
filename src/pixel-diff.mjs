import { inflateSync, crc32 } from 'node:zlib'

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
function decode(png) {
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
  check(width && height && size <= 64 * 1024 * 1024, 'Invalid or oversized PNG dimensions')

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
  const { buffer: pixels, engine } = inflateSync(compressed.subarray(0, used), {
    info: true, maxOutputLength: size
  })
  check(pixels.length === size && engine.bytesWritten === used, 'Incorrect PNG stream length')

  // Restore each sample in place. The filter byte remains at the start of each row.
  for (let row = 0; row < size; row += stride) {
    const filter = pixels[row]
    check(filter <= 4, 'Invalid PNG scanline filter')
    if (filter === 0) continue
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
  return { width, height, pixels, stride, channels, color: color.join(',') }
}

// Check that verification is possible before authorizing the change.
export function assertDecodable(png) {
  decode(png)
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
export function copyPixelDiff(before, after, frame, translated) {
  return compare(before, after, [{ x: 0, y: 0, width: frame.width, height: frame.height }], translated === true)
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
  const a = decode(before)
  const b = decode(after)
  check(a.color === b.color, 'PNG color profiles differ')
  check(a.width === b.width && a.height === b.height, 'PNG dimensions differ')
  const totalPixels = a.width * a.height
  const pixelLimit = Math.min(64, Math.floor(totalPixels / 100000))
  const points = []
  let maxChannelDelta = 0
  let changedPixels = 0, outsidePixels = 0
  let minX = a.width, minY = a.height, maxX = -1, maxY = -1
  for (let row = 0; row < a.height; row++) {
    let cursor = 0
    let i = row * a.stride + 1, j = row * b.stride + 1
    for (let col = 0; col < a.width; col++, i += a.channels, j += b.channels) {
      if (a.pixels[i] === b.pixels[j] && a.pixels[i + 1] === b.pixels[j + 1] &&
        a.pixels[i + 2] === b.pixels[j + 2] &&
        alpha(a, i) === alpha(b, j)) continue
      changedPixels++
      if (translated !== undefined) {
        maxChannelDelta = Math.max(maxChannelDelta, Math.abs(a.pixels[i] - b.pixels[j]),
          Math.abs(a.pixels[i + 1] - b.pixels[j + 1]), Math.abs(a.pixels[i + 2] - b.pixels[j + 2]),
          Math.abs(alpha(a, i) - alpha(b, j)))
        if (changedPixels <= pixelLimit) points.push({ x: col, y: row, i, j })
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
  const bounds = changedPixels
    ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null
  const result = { changedPixels, outsidePixels, bounds }
  if (translated !== undefined && changedPixels) {
    // At most ten samples per million, capped per frame. Each 3x3
    // neighbourhood may contain a changed point and at most one partner.
    const bounded = translated && !outsidePixels && changedPixels <= pixelLimit && maxChannelDelta <= 16 &&
      points.every(p => edgeSample(a, b, p) &&
        points.filter(q => Math.abs(p.x - q.x) <= 1 && Math.abs(p.y - q.y) <= 1).length <= 2)
    result.renderEvidence = { classification: bounded ? 'bounded-edge' : 'mismatch',
      changedPixels, totalPixels, maxChannelDelta, pixelLimit }
  }
  return result
}

// Compare independent exports only. Stored files and manifests still require
// exact digests. Never accept a re-encoding with a different profile or CRC.
export function sameRaster(a, b) {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((p, i) => sameRaster(p, b[i]))
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false
  if (a.equals(b)) return true
  try {
    for (const png of [a, b]) {
      for (let offset = 8; offset < png.length;) {
        const end = offset + 8 + png.readUInt32BE(offset)
        if (end + 4 > png.length || crc32(png.subarray(offset + 4, end)) !== png.readUInt32BE(end)) return false
        offset = end + 4
      }
    }
    return pixelDiff(a, b, { x: 0, y: 0, width: 1, height: 1 }).changedPixels === 0
  } catch { return false }
}
