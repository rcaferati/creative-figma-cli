// Only transport/readiness failures during a read qualify. Never infer
// availability from an unknown error, document mismatch or a partial edit.
const unavailable = new Set([
  'browser-busy', 'browser-disconnected', 'browser-timeout', 'browser-owner-stopped',
  'bridge-busy', 'bridge-disconnected', 'bridge-timeout', 'desktop-busy', 'desktop-check-busy',
  'browser-owner-outdated', 'browser-editor-active', 'browser-font-unavailable', 'desktop-check-timeout', 'desktop-timeout',
  'bridge-not-idle', 'window-minimized', 'figma-hidden', 'inactive-window-required',
  'background-pairing-unavailable', 'pairing-notification-unavailable', 'tab-unavailable',
  'editor-not-ready', 'editor-off-space', 'menu-busy', 'figma-foreground', 'pairing-deferred', 'session-reconnecting'
])
export function unavailableRead(event) {
  return event?.role === 'observer' && !event.assignments && unavailable.has(event.reason)
}
