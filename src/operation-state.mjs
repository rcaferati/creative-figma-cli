// Keep these values separate from journal verification (which is an
// immutable receipt). Neither a successful preview nor an idle transport
// proves a document change.
const deferred = new Set([
  'pairing-deferred','route-owner-unavailable','route-owner-busy','route-view-busy','other-desktop','editor-off-space','accessibility-incomplete',
  'route-unavailable','route-editor-unavailable','route-target-unconfirmed','author-busy',
  'reader-busy','resident-attached','bridge-busy','browser-standby-required','session-reconnecting',
  'figma-foreground','desktop-busy','launcher-busy','menu-busy','pair-start-interrupted'
])
export const uncertainPair = code => ['dispatch-interrupted','background-plugin-unconfirmed',
  'route-restore-unconfirmed','reporting-restore-failed','helper-interrupted'].includes(code)
const lost = new Set(['reader-disconnected','bridge-disconnected','coordinator-disconnected',
  'worker-disconnected','bridge-timeout','desktop-context-lost','stale-coordinator'])
const pending = new Set(['created-unverified','revised-unverified','promoted-unverified'])

export function routingState(row = {}, error) {
  const code = error ?? row.desktop?.reason
  const state = row.resident?.state ?? row.state
  const connection = !error && state === 'connected' ? (row.attached || row.resident?.attached ? 'attached' : 'idle')
    : uncertainPair(code) ? 'unconfirmed' : deferred.has(code) ? 'deferred'
    : lost.has(code) ? 'interrupted' : row.stopped || row.ended || row.reader === 'closed' ? 'closed'
    : ['renewing','reconnecting','inflight'].includes(state) ? state
    : row.desktop?.transport && row.ready ? 'idle' : 'unknown'
  const result = {connection, dispatch:'unknown', verification:'unknown', delivery:'unconfirmed'}
  if (row.status === 'verified' && row.operation && row.issued !== false) {
    Object.assign(result,{dispatch:row.acknowledged === false ? 'issued' : 'acknowledged',verification:'verified',delivery:'verified'})
    if (row.observation === 'conflict' || row.observation === 'unavailable' ||
        ['conflict','unavailable'].includes(row.outcomes?.observation) || row.rendering === 'recheck-failed') {
      result.verification = 'recheck-required'
      result.delivery = 'previously-verified'
    }
  } else if (row.status === 'not-executed') {
    Object.assign(result,{dispatch:row.issued ? 'issued' : 'unknown',verification:'not-executed',delivery:'not-executed'})
  } else if (pending.has(row.status) || row.acknowledged === true) {
    Object.assign(result,{dispatch:'acknowledged',verification:'pending',delivery:'observed'})
  } else if (row.issued === true || row.status === 'write-unresolved') {
    Object.assign(result,{dispatch:'issued',verification:'pending',delivery:'uncertain'})
  } else if ((row.issued === false && row.status !== 'started') || row.status === 'refused' || row.plan && row.digest) {
    Object.assign(result,{dispatch:'not-issued',verification:'not-applicable',delivery:'not-delivered'})
  } else if (row.documentWrites === 0 || row.request && row.reader) {
    Object.assign(result,{dispatch:'read-only',verification:'not-applicable',delivery:'not-applicable'})
  }
  if (code) Object.assign(result,{reason:code,queued:false})
  return result
}

export function describe(report) {
  return {...report,routing:routingState(report)}
}

export function refusal(code, row) {
  const routing = routingState(row,code)
  return {routing, ...(routing.connection === 'deferred' && {status:'deferred'}),
    ...(['deferred','unconfirmed','interrupted'].includes(routing.connection) &&
      {queued:false,userActionRequired:false}),
    ...(uncertainPair(code) && {pairing:'unconfirmed'}),
    ...(['pair-start-interrupted','editor-off-space'].includes(code) && {pairing:'not-sent'})}
}
