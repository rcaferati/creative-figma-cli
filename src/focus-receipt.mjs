import { check } from './commands.mjs'
import { focusFrames, paginate } from './focus.mjs'
import { privateDir } from './local.mjs'
import { sourcePins, verifiedRead } from './plan.mjs'

// Does not touch the CLI registration, current reader, or document. An observation
// can inform a decision. Only an exploration review supplies a revision baseline.
export function focusReceipt(root, options) {
  const { receipt, ...selection } = options
  check(!selection.changed, 'revision-required')
  const { record, data } = verifiedRead(privateDir(root), receipt, ['index', 'children', 'layers', 'render', 'sources'])
  const summary = { receipt, kind: data.kind, observedAt: record.observedAt }
  if (data.kind === 'children' || data.kind === 'index') {
    const { frame, depth, node, name } = selection
    check(frame === undefined && depth === undefined && (node === undefined || name === undefined), 'conflicting-focus')
    const pageId = data.pageId ?? data.target
    const all = [...(data.pages ?? []).map(p => ({ ...p, type: 'PAGE' })), ...data.children]
    const rows = all.filter(item => (node === undefined || node === item.id) &&
      (name === undefined || name === item.name))
    const { items, pagination } = paginate(rows, selection)
    if (node === undefined && name === undefined) return { ...summary, pageId, items, pagination }
    check(rows.length > 0, 'focus-target-not-found')
    return rows.length === 1 ? { ...summary, pageId, target: rows[0] }
      : { ...summary, pageId, target: null, ambiguous: true, matches: items, pagination,
        next: 'Choose the exact --node ID.' }
  }
  if (data.kind !== 'sources') {
    return { ...summary, ...focusFrames([{ id: data.target, layers: data.layers }], selection) }
  }
  const pins = sourcePins(data)
  const frames = data.sources.map(({ target, layers }) => ({ id: target, layers }))
  // Even for overlapping pins, list each distinct root so the caller can
  // disambiguate a nested match with --frame.
  if (selection.frame === undefined && selection.node === undefined && selection.name === undefined) {
    const { items, pagination } = paginate(frames, selection)
    return { ...summary, frames: items.map(frame => {
      const [item] = focusFrames([frame], { depth: selection.depth }).frames
      const pin = pins.find(p => p.target === frame.id)
      return { ...item, pageId: pin.path[0].id, layerCount: pin.layerCount, sha256: pin.sha256 }
    }), pagination }
  }
  const result = focusFrames(frames, selection)
  if (result.target) {
    result.target.source = pins.find(pin => pin.target === result.target.frame)
  }
  return { ...summary, ...result }
}
