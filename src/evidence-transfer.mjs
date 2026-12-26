import { check } from './commands.mjs'

// One accumulator per dispatch, scoped by the existing private task ticket.
// Never concatenate two operations, skip a part, or resume a lost stream.
export function evidenceTransfer() {
  const limit = 160 * 1024 * 1024
  const part = 4 * 1024 * 1024
  let pending
  return (path, body, phase) => {
    if (path === '/part') {
      const { route, index, text } = body
      check(['preflight', 'authorize', 'complete', 'checkpoint'].includes(route) &&
        Object.keys(body).length === 3 && typeof text === 'string' && text.length > 0 &&
        text.length <= part, 'unexpected-bridge-message')
      pending ??= { phase, route, parts: [], bytes: 0, units: 0 }
      const stream = pending
      check(phase === stream.phase && route === stream.route && index === stream.parts.length &&
        stream.units === index * part, 'unexpected-bridge-message')
      stream.bytes += Buffer.byteLength(text)
      check(stream.bytes <= limit, 'payload-too-large')
      stream.units += text.length
      stream.parts.push(text)
      return { received: stream.parts.length }
    }
    if (!pending) return { body }
    const stream = pending
    pending = undefined
    check(path === '/' + stream.route && phase === stream.phase && stream.parts.length >= 2 &&
      body?.parts === stream.parts.length && body.units === stream.units &&
      Object.keys(body).length === 2, 'unexpected-bridge-message')
    return { body: JSON.parse(stream.parts.join('')) }
  }
}
