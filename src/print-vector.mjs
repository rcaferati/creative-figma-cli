// Parse the SVG path grammar in one pass. Work in source units until each
// segment is complete. Affine scaling then also applies to its control points.
const numeric = /[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?/y
function valid(ok) { if (!ok) throw Error('invalid-vector') }
const mirror = (p,c) => c ? [2*p[0]-c[0],2*p[1]-c[1]] : p
const third = (a,b) => [(a[0]+2*b[0])/3,(a[1]+2*b[1])/3]

// SVG endpoint-to-center conversion. Split first, then approximate each
// elliptical span with tangent-matched cubics. Keep exact endpoints.
function arc(from, rx, ry, degrees, large, sweep, to, emit) {
  valid(rx>=0 && ry>=0)
  if (from[0]===to[0] && from[1]===to[1]) return
  if (!rx || !ry) return emit('L',to)
  const theta=(degrees%360)*Math.PI/180, c=Math.cos(theta),s=Math.sin(theta)
  const dx=(from[0]-to[0])/2,dy=(from[1]-to[1])/2
  const u=c*dx+s*dy,v=-s*dx+c*dy
  const correction=Math.max(1,Math.hypot(u/rx,v/ry))
  rx*=correction; ry*=correction
  const factor=(large===sweep?-1:1)*Math.sqrt(Math.max(0,1/((u/rx)**2+(v/ry)**2)-1))
  const ox=factor*rx*(v/ry), oy=-factor*ry*(u/rx)
  const cx=(from[0]+to[0])/2+c*ox-s*oy,cy=(from[1]+to[1])/2+s*ox+c*oy
  const start=Math.atan2((v-oy)/ry,(u-ox)/rx)
  let span=Math.atan2((-v-oy)/ry,(-u-ox)/rx)-start
  if (sweep && span<0) span+=Math.PI*2
  if (!sweep && span>0) span-=Math.PI*2
  const count=Math.max(1,Math.ceil(Math.abs(span)/(Math.PI/4)))
  valid(Number.isFinite(count) && count<=8)
  const step=span/count, k=4/3*Math.tan(step/4)
  function point(t,d=0) {
    const x=rx*(Math.cos(t)-d*Math.sin(t)),y=ry*(Math.sin(t)+d*Math.cos(t))
    return [cx+c*x-s*y,cy+s*x+c*y]
  }
  for(let i=0;i<count;i++){
    const t=start+i*step
    emit('C',point(t,k),point(t+step,-k),i+1===count?to:point(t+step))
  }
}

export function parsePath(d, emit) {
  valid(typeof d==='string' && d.length<=4*1024*1024)
  let i=0, command, p=[0,0], origin, cubic, quadratic, arcs=0
  const space=()=>{while(i<d.length && /[\t\n\r ]/.test(d[i]))i++}
  let first
  function read(flag=false) {
    space()
    if(!first && d[i]===','){i++;space()}
    first=false
    if(flag){valid(d[i]==='1'||d[i]==='0');return Number(d[i++])}
    numeric.lastIndex=i
    const hit=numeric.exec(d)
    valid(hit && Number.isFinite(+hit[0]))
    i=numeric.lastIndex
    return +hit[0]
  }
  space()
  valid(d[i]==='M'||d[i]==='m')
  while(i<d.length){
    first=/[a-z]/i.test(d[i])
    if(first)command=d[i++]
    valid(command)
    const op=command.toUpperCase(), relative=op!==command
    const x=()=>read()+(relative?p[0]:0), y=()=>read()+(relative?p[1]:0)
    const xy=()=>[x(),y()]
    let q, c, end
    switch(op){
      case 'M':
        origin=end=xy(); emit('M',end)
        command=relative?'l':'L'
        break
      case 'L': case 'H': case 'V':
        end=[op==='V'?p[0]:x(),op==='H'?p[1]:y()]
        emit('L',end)
        break
      case 'Q': case 'T':
        q=op==='Q'?xy():mirror(p,quadratic)
        end=xy()
        emit('C',third(p,q),third(end,q),end)
        break
      case 'C': case 'S': {
        const a=op==='C'?xy():mirror(p,cubic)
        c=xy();end=xy();emit('C',a,c,end)
        break
      }
      case 'A': {
        const rx=read(),ry=read(),angle=read(),large=read(true),sweep=read(true)
        end=xy();arcs++
        arc(p,rx,ry,angle,large,sweep,end,emit)
        break
      }
      case 'Z':
        end=origin;emit('Z');command=undefined
        break
      default: throw Error('invalid-vector')
    }
    p=end;cubic=c;quadratic=q
    space()
  }
  return arcs
}

function extrema(a,b,c,d,include){
  const h=-a+3*b-3*c+d,k=2*(a-2*b+c),l=b-a
  function at(t){
    if(t>0&&t<1){
      const s=1-t
      include(s*s*s*a+3*s*s*t*b+3*s*t*t*c+t*t*t*d)
    }
  }
  if(Math.abs(h)<1e-12) at(-l/k)
  else if(k*k>=4*h*l){
    const z=Math.sqrt(k*k-4*h*l)
    at((-k+z)/(2*h));at((-k-z)/(2*h))
  }
}

export function vector(a,m,budget={left:350000}) {
  const [A,B,C,D,E,F]=m??[1,0,0,1,0,0]
  const lo=[Infinity,Infinity],hi=[-Infinity,-Infinity]
  const parts=[]
  let prior,start
  const arcs=parsePath(a.d,(op,...coords)=>{
    valid(--budget.left>=0)
    const pts=coords.map(([x,y])=>{
      x+=a.x??0;y+=a.y??0
      return [A*x+C*y+E,B*x+D*y+F]
    })
    if(op==='Z'){prior=start;parts.push(['Z']);return}
    const end=pts.at(-1)
    if(op==='M')start=end
    for(let j=0;j<2;j++){
      const include=v=>{
        valid(Number.isFinite(v)&&Math.abs(v)<=1e8)
        lo[j]=Math.min(lo[j],v);hi[j]=Math.max(hi[j],v)
      }
      include(end[j])
      if(op==='C')extrema(prior[j],pts[0][j],pts[1][j],end[j],include)
    }
    parts.push([op,...pts]);prior=end
  })
  const coord=n=>String(+n.toFixed(6))
  const d=parts.map(([op,...pts])=>op+pts.map(([x,y])=>coord(x-lo[0])+' '+coord(y-lo[1])).join(' ')).join(' ')
  return {d,arcs,x:lo[0],y:lo[1],width:hi[0]-lo[0],height:hi[1]-lo[1]}
}
