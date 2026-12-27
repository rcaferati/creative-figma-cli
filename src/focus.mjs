import { check } from './commands.mjs'
import { reviewedLayers } from './journal.mjs'
import { layoutEligibility } from './layout-plan.mjs'
import { editEligibility } from './revise.mjs'

function number(value, fallback, min, max) {
  if (value === undefined) return fallback
  check(/^(0|[1-9]\d*)$/.test(value) && Number(value) >= min && Number(value) <= max, 'invalid-focus-range')
  return Number(value)
}

export function paginate(items, options = {}) {
  const limit = number(options.limit, 20, 1, 100)
  // A page index can contain 10,000 pages and 10,000 top-level layers.
  const offset = number(options.offset, 0, 0, Math.max(10000, items.length))
  const total = items.length
  const pagination = { offset, limit, total, nextOffset: offset + limit < total ? offset + limit : null }
  return { items: items.slice(offset, offset + limit), pagination }
}

// Only summarize the requested branch. Keep text, layer effects and image
// payloads out of lists, even when a name matches more than one layer.
export function focusFrames(frames, options = {}) {
  const { frame, node, name } = options
  check(!options.changed, 'revision-required')
  check(node === undefined || name === undefined, 'conflicting-focus')
  const depth = number(options.depth, 1, 0, 4)
  const selected = frames.filter(f => frame === undefined || frame === f.id)
  check(selected.length, 'focus-frame-not-found')
  const byId = new Map(), children = new Map()
  for (const f of selected) {
    for (const layer of f.layers) {
      check(!byId.has(layer.id), 'ambiguous-focus-scope')
      byId.set(layer.id, { frame: f.id, layer })
      if (!children.has(layer.parentId)) children.set(layer.parentId, [])
      children.get(layer.parentId).push(layer.id)
    }
  }
  function summary(id) {
    const { frame, layer } = byId.get(id)
    const { parentId, type, name, x, y, width, height } = layer
    return { frame, id, parentId, type, name, x, y, width, height, childCount: children.get(id)?.length ?? 0 }
  }
  function list(key, ids) {
    const { items, pagination } = paginate(ids, options)
    return { [key]: items.map(summary), pagination }
  }
  if (frame === undefined && node === undefined && name === undefined) {
    return list('frames', selected.map(f => f.id))
  }
  let id = node ?? frame
  if (name !== undefined) {
    const matches = []
    for (const { layer } of byId.values()) if (layer.name === name) matches.push(layer.id)
    // Check uniqueness before pagination, including with --limit 1.
    if (matches.length > 1) return { target: null, ambiguous: true, ...list('matches', matches),
      next: 'Repeat with --node ID instead of --name, or narrow the search with --frame ID.' }
    id = matches[0]
  }
  check(byId.has(id), 'focus-target-not-found')
  const { layer } = byId.get(id)
  const path = []
  for (let current = layer; current; current = byId.get(current.parentId)?.layer) {
    check(path.length < byId.size, 'invalid-focus-path')
    path.push(current.id)
  }
  const target = { ...summary(id), path: path.reverse() }
  for (const key of ['visible', 'locked', 'opacity', 'layoutMode', 'rotation', 'characters',
    'fontName', 'fontSize', 'cornerRadius', 'strokeWeight', 'textStyleId', 'textAlignHorizontal', 'textAutoResize', 'mainComponentId']) {
    if (Object.hasOwn(layer, key)) target[key] = layer[key]
  }
  const descendants = []
  function walk(parent, remaining) {
    if (!remaining) return
    for (const id of children.get(parent) ?? []) {
      descendants.push(id)
      walk(id, remaining - 1)
    }
  }
  walk(id, depth)
  return { target, ...list('descendants', descendants) }
}

export function focus(root, options) {
  const { operation, changed, ...selector } = options
  check(!changed || (selector.node === undefined && selector.name === undefined), 'conflicting-focus')
  const { row, data, change, changes, parentOperation, sources, derivations, mappings, derivedAfter } = reviewedLayers(root, operation)
  const { action, status, next } = row
  const summary = { operation, action, status, next }
  if (!data) return { ...summary, baseline: null, frames: [] }
  if (changed && changes) {
    const scoped = changes.filter(e => !selector.frame || selector.frame === e.frame)
    check(scoped.length, 'focus-frame-not-found')
    const { items, pagination } = paginate(scoped, { ...selector, limit: selector.limit ?? '64' })
    return { ...summary, baseline: row.verification.receipt, verifiedAt: row.verifiedAt,
      pageId: data.pageId, page: data.pageName, parentOperation, changes: items, pagination }
  }
  if (changed) {
    check(change, 'revision-required')
    selector.node = change.node
  }
  const result = focusFrames(data.frames, selector)
  if (change) {
    // A summary should identify the edit without exposing its text in a
    // query for another branch. --changed focuses the revised layer itself.
    const { parentOperation, frame, node, property } = change
    result.change = result.target?.id === node ? change : { parentOperation, frame, node, property }
  }
  if (result.target) {
    const target = result.target
    const frame = data.frames.find(f => f.id === target.frame)
    const index = new Map(frame.layers.map(layer => [layer.id, layer]))
    const eligibility = editEligibility(frame.id, index, index.get(target.id))
    if (change || changes) {
      // A revision receipt supports promotion. Only an exploration review
      // can supply evidence for another revision.
      for (const property of eligibility.editable) eligibility.blocked[property] = 'fresh-review-required'
      eligibility.editable = []
    } else target.layout = layoutEligibility(frame.id, index, index.get(target.id))
    Object.assign(target, eligibility)
    for (const { source, copy, mapping } of mappings ?? []) {
      const origin = mapping.find(item => item.copy === target.id)
      if (origin) target.origin = { source: origin.source, sourceRoot: source, copyRoot: copy }
    }
  }
  return { ...summary, baseline: row.verification.receipt, verifiedAt: row.verifiedAt,
    pageId: data.pageId, page: data.pageName, ...(sources && { sources }), ...(derivations && { derivations }),
    ...(derivedAfter && { derivedAfter }), ...result }
}
