export const maxFontWait = 30000
export function fontTimeout(value = process.env.CREATIVE_FIGMA_FONT_TIMEOUT_MS) {
  if (value === undefined) return maxFontWait
  if (!/^(0|[1-9]\d{0,4})$/.test(value) || Number(value) > maxFontWait) {
    throw Error('invalid-font-timeout')
  }
  return Number(value)
}

// Only bounded fields can cross the local channels or appear in CLI output.
// Never forward an exception body, document text or layer names.
export function fontFields(value) {
  const label = s => typeof s === 'string' && s.length && s.length <= 96 &&
    !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(s)
  const failed = value?.failedFontLoad
  if (label(failed?.family) && label(failed?.style)) {
    return { failedFontLoad: { family: failed.family, style: failed.style } }
  }
  const info = value?.missingFonts
  if (!info) return {}
  const { layers, waitedMs, faces, truncated } = info
  if (!Number.isSafeInteger(layers) || layers < 1 || layers > 10000 ||
    !Number.isSafeInteger(waitedMs) || waitedMs < 0 || typeof truncated !== 'boolean' ||
    !Array.isArray(faces) || faces.length > 12) return {}
  if (!faces.every(face => label(face?.family) && label(face?.style))) return {}
  return { missingFonts: { layers, faces: faces.map(({ family, style }) => ({ family, style })), truncated, waitedMs } }
}
