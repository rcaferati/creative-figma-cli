import { limits } from '../bridge/transfer.mjs'
import { check } from './commands.mjs'

export { limits }
export const jsonSize = value => Buffer.byteLength(JSON.stringify(value))
export const receiptLimit = name => ['scope.json', 'history.json', 'siblings.json', 'destination.json'].includes(name)
  ? limits.transfer : limits.file

// Never admit a baseline that its independent observer or journal cannot
// read. Reserve space for changes in IDs, coordinates and the view envelope.
export function checkScope(scope, projected = 0) {
  check(jsonSize(scope) + projected + limits.reserve <= receiptLimit('scope.json'), 'payload-too-large')
}

// The observer returns the protected page and the independently bounded
// draft on separate channels. Reserve growth only on the protected side.
// An append needs at least one free slot in the 10,000-root index.
export function checkAdmission(state, append = false) {
  checkScope(state)
  if (append) {
    check(state.append?.roots?.length < 10000, 'destination-full')
    check(limits.frame + 1 <= receiptLimit('layers.json'), 'payload-too-large')
  }
}

export function checkReceipt(name, data) {
  check(Buffer.byteLength(data) <= receiptLimit(name), 'payload-too-large')
}
