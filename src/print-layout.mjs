import {check} from './commands.mjs'
import {vector} from './print-vector.mjs'

const fields = {
  svg:'x y width height fill clip stroke strokeWidth strokeAlign', group:'x y width height clip',
  rect:'x y width height rx fill stroke strokeWidth strokeAlign',
  ellipse:'cx cy rx ry fill stroke strokeWidth strokeAlign', circle:'cx cy r fill stroke strokeWidth strokeAlign',
  text:'x y value fill fontFamily fontWeight fontStyle fontSize letterSpacing lineHeight textAnchor dominantBaseline',
  line:'x1 y1 x2 y2 stroke strokeWidth strokeLinecap', image:'x y width height href fit'
}
for (const type of ['polyline','path','polygon'])
  fields[type]='x y d fill fillRule stroke strokeWidth strokeLinecap strokeLinejoin'

const container = tag=>tag==='svg'||tag==='group'
const identity=[1,0,0,1,0,0]
const finite = n=>Number.isFinite(n)&&Math.abs(n)<=1e8
const dimensions = (w,h)=>[w,h].every(x=>finite(x)&&x>0)
const anchor = v=>v==='middle'?.5:v==='end'||v==='bottom'?1:0

// A native transform has unit columns. Carry the remaining scale through a
// container to every child, with translation expressed in its parent's units.
function decompose(matrix,parent,metrics,keepAspect) {
  const [a,b,c,d,e,f]=matrix??identity
  const [u,v]=parent?.scale??[1,1]
  const sx=Math.hypot(a*u,b*v), sy=Math.hypot(c*u,d*v)
  check(dimensions(sx,sy)&&Math.abs((a*d-b*c)*u*v/(sx*sy))>1e-9,'singular-print-transform')
  let axes=[a*u/sx,b*v/sx,c*u/sy,d*v/sy]
  if(matrix)metrics.transformed++
  if(Math.abs(axes[0]*axes[2]+axes[1]*axes[3])>1e-7)metrics.skewed++
  if(keepAspect && Math.abs(sx-sy)>1e-10*Math.max(sx,sy)){
    // Find orthogonal directions of equal length under M. Then M = B R s
    // with unit-column B, rotation R and scalar s. This preserves live type
    // and strokes under anisotropic scaling without outlining or rasterizing.
    const dot=a*c*u*u+b*d*v*v
    const phi=Math.atan2(sx*sx-sy*sy,-2*dot)/2
    const cs=Math.cos(phi),sn=Math.sin(phi),s=Math.hypot(sx,sy)/Math.SQRT2
    axes=[a*u/s,b*v/s,c*u/s,d*v/s]
    const [A,B,C,D]=axes
    const basis=[A*cs+C*sn,B*cs+D*sn,C*cs-A*sn,D*cs-B*sn]
    metrics.basisFrames++
    return {axes,scale:[s,s],basis,inner:[cs,-sn,sn,cs],x:e*u,y:f*v}
  }
  return {axes,scale:[sx,sy],x:e*u,y:f*v}
}

function shift(row,x,y){
  const [a,b,c,d]=row.axes
  row.x+=a*x+c*y;row.y+=b*x+d*y
  check(finite(row.x)&&finite(row.y),'invalid-print-position')
}

// Bounds in the parent, including each oriented child and unclipped overflow.
// After measuring, rebase children once. Their world coordinates stay fixed.
function measure(nodes,metrics) {
  for(let i=nodes.length-1;i>0;i--){
    const n=nodes[i],children=n.children
    let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity
    for(const child of children){
      const {box:[l,t,r,b]}=child
      left=Math.min(left,l);right=Math.max(right,r);top=Math.min(top,t);bottom=Math.max(bottom,b)
    }
    if(n.auto){
      metrics.inferredGroups++
      if(!children.length)left=top=right=bottom=0
      // Expand outward to whole units. This keeps the fractional origin
      // of a child's drawing unchanged when rebasing a tight group.
      left=Math.floor(left);top=Math.floor(top)
      n.width=Math.max(.01,Math.ceil(right)-left);n.height=Math.max(.01,Math.ceil(bottom)-top)
      check(dimensions(n.width,n.height),'unsupported-print-bounds')
      shift(n,left,top)
      for(const child of children){child.x-=left;child.y-=top}
      left=top=0;right=n.width;bottom=n.height
    }
    const margin=n.stroke==='none'||n.strokeAlign==='inside'?0:(n.strokeWidth??1)*(n.strokeAlign==='outside'?1:.5)
    if(n.clip??(n.tag==='svg')){left=top=0;right=n.width;bottom=n.height}
    left=Math.min(left,-margin);top=Math.min(top,-margin)
    right=Math.max(right,n.width+margin);bottom=Math.max(bottom,n.height+margin)
    const [a,b,c,d]=n.axes
    const l=n.x+Math.min(a*left,a*right)+Math.min(c*top,c*bottom)
    const t=n.y+Math.min(b*left,b*right)+Math.min(d*top,d*bottom)
    n.box=[l,t,l+Math.abs(a)*(right-left)+Math.abs(c)*(bottom-top),t+Math.abs(b)*(right-left)+Math.abs(d)*(bottom-top)]
    check(n.box.every(finite),'unsupported-print-bounds')
  }
}

function normalize(instruction,i,nodes,metrics,budget) {
  check(Array.isArray(instruction)&&[4,5].includes(instruction.length),'invalid-print-element')
  const [tag,parent,a,m,size]=instruction
  check(typeof tag==='string'&&Object.hasOwn(fields,tag)&&a&&typeof a==='object'&&!Array.isArray(a)&&
    Number.isInteger(parent)&&parent>=0&&parent<=i&&
    (parent?container(nodes[parent].tag)&&nodes[parent].depth<128:tag==='svg'),'invalid-print-element')
  const allowed=('name opacity transform '+fields[tag]).split(' ')
  check(Object.keys(a).every(k=>allowed.includes(k)&&
    (['boolean','string'].includes(typeof a[k])||Number.isFinite(a[k]))),'invalid-print-attributes')
  check((a.transform===undefined&&m===null)||(typeof a.transform==='string'&&Array.isArray(m)&&m.length===6&&m.every(finite)),'unsupported-print-transform')
  const {x=0,y=0,width:w,height:h,transform,d:raw,...attrs}=a
  const keepAspect=tag==='text'||tag==='image'||!!a.rx&&tag==='rect'||(a.stroke&&a.stroke!=='none')
  const row={...attrs,tag,parent,...decompose(m,nodes[parent],metrics,keepAspect),children:[],depth:(nodes[parent]?.depth??0)+1}
  check(!row.basis||parent,'unsupported-root-scale')
  const [sx,sy]=row.scale
  const uniform=Math.abs(sx-sy)<1e-7*Math.max(sx,sy)
  row.fill??=container(tag)||tag==='line'?'none':'#000'
  row.stroke??='none'
  if(row.stroke!=='none'){
    check(uniform,'nonuniform-print-stroke')
    row.strokeWidth=(row.strokeWidth??1)*sx
  }
  let ox=x*sx,oy=y*sy,width=w*sx,height=h*sy
  if(['path','polygon','polyline','line'].includes(tag)){
    const d=tag==='line'?'M'+(a.x1??0)+' '+(a.y1??0)+' L'+(a.x2??0)+' '+(a.y2??0):raw
    let v
    try{v=vector({x,y,d},[sx,0,0,sy,0,0],budget)}catch{throw Error(budget.left<0?'print-path-limit':'unsupported-print-path')}
    metrics.arcs+=v.arcs;metrics.vectors++
    row.d=v.d;ox=v.x;oy=v.y;width=v.width;height=v.height
    check(row.d.length<=2*1024*1024,'print-path-limit')
  }else if(tag==='circle'||tag==='ellipse'){
    const rx=a.r??a.rx,ry=a.r??a.ry
    ox=((a.cx??0)-rx)*sx;oy=((a.cy??0)-ry)*sy
    width=rx*2*sx;height=ry*2*sy
    check(dimensions(width,height),'unsupported-print-bounds')
  }else if(tag==='text'){
    check(typeof a.value==='string','invalid-print-text')
    check(uniform,'nonuniform-print-text')
    metrics.texts++
    row.fontSize=(a.fontSize??16)*sy
    row.lineHeight=(a.lineHeight??a.fontSize??16)*sy
    if(typeof a.letterSpacing==='number')row.letterSpacing*=sx
    check(size===undefined||(Array.isArray(size)&&size.length===2&&size.every(n=>finite(n)&&n>=0)),'invalid-print-measurement')
    // V1 prints made before measured text carried no box. Actual text is
    // still anchored from the native dimensions when the recipe runs.
    if(!size)metrics.unmeasuredText++
    width=(size?.[0]??0)*sx;height=(size?.[1]??0)*sy
    row.ax=anchor(a.textAnchor);row.ay=anchor(a.dominantBaseline)
    ox-=row.ax*width;oy-=row.ay*height
  }else if(tag==='group'&&w===undefined&&h===undefined&&!a.clip){
    row.auto=true
  }else{
    check(dimensions(width,height),'unsupported-print-bounds')
    if(a.rx){check(uniform,'nonuniform-print-radius');row.rx=a.rx*sx}
    if(tag==='image'){
      check(uniform,'nonuniform-print-image')
      metrics.images++
    }
  }
  row.width=width;row.height=height
  shift(row,ox,oy)
  if(parent)nodes[parent].children.push(row)
  return row
}

export function arrange(p){
  const metrics={inferredGroups:0,transformed:0,skewed:0,basisFrames:0,arcs:0,vectors:0,texts:0,unmeasuredText:0,images:0,relocatedRoots:0}
  const nodes=[null],budget={left:500000}
  for(const [i,item] of p.elements.entries()){
    try{nodes.push(normalize(item,i,nodes,metrics,budget))}
    catch(e){e.element=i+1;throw e}
  }
  measure(nodes,metrics)
  const placed=[]
  const rows=nodes.slice(1).map((n,index)=>{
    if(!n.parent){
      const [l,t,r,b]=n.box
      let right=r
      if(placed.some(q=>l<q.right&&q.left<r&&t<q.bottom&&q.top<b)){
        const dx=Math.max(...placed.map(q=>q.right))+50-l
        n.x+=dx;right+=dx;metrics.relocatedRoots++
      }
      placed.push({left:l+right-r,top:t,right,bottom:b})
    }
    const {children,auto,scale,box,depth,axes,...a}=n
    if(p.elements[index][3]||axes.some((v,i)=>Math.abs(v-identity[i])>1e-12))a.axes=axes
    if(a.basis)a.basisName='CAPE · affine basis '+(index+1)
    return a
  })
  check(placed.length===p.roots&&!p.sourceIds.length,'invalid-print-roots')
  return {rows,metrics}
}
