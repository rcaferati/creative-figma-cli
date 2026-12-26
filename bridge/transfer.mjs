// Serialized into both transports. Only the final message can request a
// permit or complete a task. Parts are data and never trigger dispatch.
export async function transfer(route, value, send) {
  const text = JSON.stringify(value)
  const size = 4 * 1024 * 1024
  if (text.length <= size) return send(route, text)
  if (text.length > 160 * 1024 * 1024) throw Error('payload-too-large')
  let parts = 0
  for (let i = 0; i < text.length; i += size) {
    const reply = await send('part', JSON.stringify({ route, index: parts, text: text.slice(i, i + size) }))
    if (reply.received !== ++parts) throw Error('invalid-task')
  }
  return send(route, JSON.stringify({ parts, units: text.length }))
}
