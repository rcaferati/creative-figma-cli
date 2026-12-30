import { observe } from './observe.mjs'
import { inspectDrafts } from './inspect-drafts.mjs'

// Share the browser task's read-only font budget across all captures. The
// Desktop plugin still receives its original self-contained functions.
export function readers(browser) {
  return browser ? {
    observe: '(f,r,_,g,d,l)=>(' + observe + ')(f,r,transport.fonts,g,false,l)',
    inspectDrafts: '(f,r,g)=>(' + inspectDrafts + ')(f,r,g,transport.fonts)'
  } : { observe, inspectDrafts }
}
