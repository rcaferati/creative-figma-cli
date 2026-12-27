import { reviewedLayers } from './journal.mjs'
import { editable } from './revise.mjs'

export function context(root, operation) {
  const { row, data, parentOperation } = reviewedLayers(root, operation)
  const { action, status, next } = row
  const summary = { operation, action, status, next }
  if (!data) return { ...summary, baseline: null, frames: [] }

  const baseline = row.verification.receipt
  const revisable = action === 'explore'
  return {
    ...summary, baseline, verifiedAt: row.verifiedAt, pageId: data.pageId,
    ...(parentOperation && { parentOperation, refresh: 'creative-figma review --operation ' + parentOperation }),
    frames: data.frames.map(frame => ({
      id: frame.id, name: frame.name, width: frame.width, height: frame.height,
      editable: revisable ? editable(frame) : []
    })),
    next: revisable ? 'Edit in place with revise --from ' + operation + ' --baseline ' + baseline +
      '. For additions use explore --destination ' + data.pageId + '.'
      : 'For the next edit run creative-figma review --operation ' + parentOperation +
        ' and use revise --from ' + parentOperation + ' with the fresh review receipt. ' +
        'For an approved copy use promote --from ' + operation + ' --baseline ' + baseline + '.'
  }
}
