import { reviewedLayers } from './journal.mjs'
import { editable } from './revise.mjs'

export function context(root, operation) {
  const { row, data } = reviewedLayers(root, operation)
  const { action, status, next } = row
  const summary = { operation, action, status, next }
  if (!data) return { ...summary, baseline: null, frames: [] }

  const baseline = row.verification.receipt
  const revisable = action === 'explore'
  return {
    ...summary, baseline, verifiedAt: row.verifiedAt,
    frames: data.frames.map(frame => ({
      id: frame.id, name: frame.name, width: frame.width, height: frame.height,
      editable: revisable ? editable(frame) : []
    })),
    next: 'Use --from ' + operation + ' --baseline ' + baseline +
      ' with ' + (revisable ? 'revise or promote' : 'promote') + ' to propose a new operation.'
  }
}
