// Fixed guest. Each string contains data, never another function. Decode one
// group of rows at a time to keep large drawings out of the options channel.
async function capeDrawing(api,page,options,check) {
  const blocks = 'BLOCKS'
  const nodes=[page],roots=[],fonts=new Set(),colors=new Map()
  const paint=hex=>{
    if(hex==='none')return []
    if(!colors.has(hex))colors.set(hex,api.util.solidPaint(hex))
    return [colors.get(hex)]
  }
  const weights=['Thin','Extra Light','Light','Regular','Medium','Semi Bold','Bold','Extra Bold','Black']
  function place(n,m,x,y) {
    if(m)n.relativeTransform=[[m[0],m[2],x],[m[1],m[3],y]]
    else {n.x=x;n.y=y}
  }
  for(const block of blocks){
    for(const a of JSON.parse(block)){
      const {tag,parent}=a
      const frame=tag==='svg'||tag==='group'
      const basis=a.basis&&api.createFrame()
      let container=nodes[parent]
      if(basis){
        container.appendChild(basis)
        basis.name=a.basisName
        basis.fills=[]
        basis.clipsContent=false
        container=basis
      }
      const n=frame ? api.createFrame() : tag==='text' ? api.createText() :
        tag==='circle'||tag==='ellipse' ? api.createEllipse() : a.d ? api.createVector() : api.createRectangle()
      container.appendChild(n)
      nodes.push(n)
      if(!parent)roots.push(n)
      let {x,y,width,height}=a
      n.opacity=a.opacity??1
      if(tag==='text'){
        const weight=a.fontWeight??400, italic=a.fontStyle==='italic'
        const style=italic&&weight===400?'Italic':weights[weight/100-1]+(italic?' Italic':'')
        const font={family:a.fontFamily??'Inter',style}, key=JSON.stringify(font)
        if(!fonts.has(key)){await api.loadFontAsync(font);fonts.add(key);check()}
        n.fontName=font
        n.fontSize=a.fontSize
        n.lineHeight={unit:'PIXELS',value:a.lineHeight}
        n.letterSpacing=typeof a.letterSpacing==='string'?{unit:'PERCENT',value:Number(a.letterSpacing.slice(0,-1))}:
          {unit:'PIXELS',value:a.letterSpacing??0}
        n.textAutoResize='WIDTH_AND_HEIGHT'
        n.characters=a.value
        if(a.ax||a.ay||basis){
          width=n.width;height=n.height
          const dx=(a.width-width)*a.ax,dy=(a.height-height)*a.ay
          const [A,B,C,D]=a.axes??[1,0,0,1]
          x+=A*dx+C*dy;y+=B*dx+D*dy
        }
      }else if(a.d){
        n.vectorPaths=[{data:a.d,windingRule:(a.fillRule??'nonzero').toUpperCase()}]
        n.strokeCap=!a.strokeLinecap||a.strokeLinecap==='butt'?'NONE':a.strokeLinecap.toUpperCase()
        n.strokeJoin=(a.strokeLinejoin??'miter').toUpperCase()
      }else{
        n.resize(a.width,a.height)
        if(frame)n.clipsContent=a.clip??(tag==='svg')
        if(tag==='rect'&&a.rx)n.cornerRadius=a.rx
      }
      n.fills=tag==='image'?[{type:'IMAGE',imageHash:api.createImage(api.base64Decode(a.href.split(',')[1])).hash,
        scaleMode:a.fit==='cover'?'FILL':'FIT'}]:paint(a.fill)
      n.strokes=paint(a.stroke)
      if(a.stroke!=='none'){
        n.strokeAlign=(a.strokeAlign??'center').toUpperCase()
        n.strokeWeight=a.strokeWidth
      }
      n.name=a.name??(tag==='text'?a.value.slice(0,1024):tag)
      if(basis){
        const [A,B,C,D]=a.inner
        const left=Math.min(0,A*width)+Math.min(0,C*height)
        const top=Math.min(0,B*width)+Math.min(0,D*height)
        basis.resize(Math.max(.01,Math.abs(A)*width+Math.abs(C)*height),
          Math.max(.01,Math.abs(B)*width+Math.abs(D)*height))
        place(basis,a.basis,x+a.basis[0]*left+a.basis[2]*top,y+a.basis[1]*left+a.basis[3]*top)
        place(n,a.inner,-left,-top)
      }else place(n,a.axes,x,y)
    }
    check()
  }
  return roots
}

const [prefix,suffix]=capeDrawing.toString().split("'BLOCKS'")
export const maxProgram=12*1024*1024

export function program(rows){
  const blocks=[]
  let batch=[],bytes=0
  for(const row of rows){
    const data=JSON.stringify(row),size=Buffer.byteLength(data)
    if(size>2400000)throw Error('print-element-too-large')
    if(batch.length&&(batch.length>=128||bytes+size>256*1024)){
      blocks.push('['+batch.join(',')+']')
      batch=[];bytes=0
    }
    batch.push(data);bytes+=size
  }
  blocks.push('['+batch.join(',')+']')
  const source=prefix+JSON.stringify(blocks)+suffix
  if(Buffer.byteLength(source)>maxProgram)throw Error('compiled-print-too-large')
  return {source,batches:blocks.length}
}

// Only the canonical fixed function with literal string data qualifies for
// the larger transfer envelope. Arbitrary JavaScript retains its 1 MiB limit.
export function drawingProgram(source){
  if(!source.startsWith(prefix)||!source.endsWith(suffix))return false
  try{
    const body=source.slice(prefix.length,-suffix.length)
    const blocks=JSON.parse(body)
    return Array.isArray(blocks)&&blocks.length>0&&blocks.length<=10000&&
      blocks.every(b=>typeof b==='string')&&JSON.stringify(blocks)===body
  }catch{return false}
}
