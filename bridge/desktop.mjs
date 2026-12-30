// One fixed entry for the lifetime of the host. Only a typed, single-use
// configuration crosses the network. Both implementations ship in this file.
import { authorFactory } from './author.mjs'
import { readers } from './readers.mjs'
import { runBridge } from './runtime.mjs'
import { idleRequests } from './idle.mjs'
import { statusPanel } from './panel.mjs'

async function pair(figma, origin, code, proof, reader, author) {
  try {
    if (figma.editorType !== 'figma' || figma.command !== 'pair') throw Error()
    const response = await fetch(origin + '/pair', {
      method:'POST', cache:'no-store', body:'{}',
      headers:{'Content-Type':'application/json', 'X-Creative-Figma':code}
    })
    if (!response.ok) throw Error()
    const value = await response.json()
    if (value.identity !== proof || !/^[a-f0-9]{32}$/.test(value.route) ||
        !/^[a-f0-9]{64}$/.test(value.ticket) || !/^[a-f0-9]{64}$/.test(value.proof) ||
        (value.role === 'author' && figma.root.name !== value.title)) throw Error()
    const common = { url:origin + '/' + value.route, ticket:value.ticket, proof:value.proof }
    if (value.role === 'reader') {
      return await reader(figma, { ...common, target:{title:value.title, fileKey:value.fileKey},
        command:'pair', desktopKey:value.desktopKey, persistent:value.persistent, maxReads:value.maxReads })
    }
    if (value.role === 'author') {
      return await author(figma, { ...common, title:value.title, resident:true, documentResident:true })
    }
    throw Error()
  } catch { figma.closePlugin() }
}

export function desktopEntry(origin, code, proof) {
  const reader = '(figma,job)=>(' + runBridge + ')(figma,job,' +
    [readers(false).observe, idleRequests, statusPanel].join(',') + ')'
  return '(' + pair + ')(figma,' + [origin,code,proof].map(s=>JSON.stringify(s)).join(',') +
    ',' + reader + ',' + authorFactory() + ')\n'
}
