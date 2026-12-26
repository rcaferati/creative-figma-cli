// Serialized into Desktop residents only. This is an output-only indicator.
// No document data, pairing credentials or command channel enter the iframe.
export function statusPanel(figma) {
  const html = `<!doctype html><html><head><style>
    body{margin:0;height:100vh;overflow:hidden;background:var(--figma-color-bg,#fff);
      color:var(--figma-color-text,#222);font:500 11px -apple-system,sans-serif;
      display:flex;align-items:center;padding:0 12px;gap:7px;white-space:nowrap}
    i{width:7px;height:7px;border-radius:50%;background:#12ad65}
    body[data-state=busy] i{background:#4594f8}
    body[data-state=retry] i{background:#d99419}
  </style></head><body><i></i><span role="status">Connected · Idle</span>
  <script>
    window.addEventListener('message',function(event){
      if(event.source!==parent || !event.data)return
      const state=event.data.pluginMessage
      if(!['Idle','Reading','Verifying','Editing','Reconnecting'].includes(state))return
      document.body.dataset.state=state==='Idle'?'idle':state==='Reconnecting'?'retry':'busy'
      document.querySelector('span').textContent=state==='Idle'?'Connected · Idle':state
    })
  </script></body></html>`
  try {
    const { bounds, zoom } = figma.viewport
    const options = { title:'Bridge', width:160, height:24, visible:true, themeColors:true }
    // Anchor once near the edge. Never follow the camera, move the user's
    // panel between tasks or change the viewport to make space for it.
    if (zoom > 0 && bounds && bounds.width * zoom >= 192 && bounds.height * zoom >= 96) {
      options.position = { x:bounds.x + bounds.width - 176 / zoom, y:bounds.y + 16 / zoom }
    }
    figma.showUI(html, options)
  } catch { return () => {} }
  let last = 'Idle'
  return state => {
    if (state === last) return
    try {
      figma.ui.postMessage(state)
      last = state
    } catch { /* Display errors must not interrupt confirmation or recovery. */ }
  }
}
