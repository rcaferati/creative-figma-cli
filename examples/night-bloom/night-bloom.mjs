export default function nightBloom({ svg, group, path, circle, rect, text }, { ink = '#FF462E' } = {}) {
  // Four separations. The sky is the key plate and supplies the carved lines.
  const key = '#141426', white = '#FFF2D4', leaf = '#C9E594'
  const layer = (name,children)=>group({name}, children)
  const cut = (name,fill,d)=>path(d,{name,fill})
  const round = (v)=>Math.round(v*100)/100
  const pt = (p)=>p.map(round).join(' ')
  const lerp = (a,b,k)=>a.map((x,i)=>x+(b[i]-x)*k)
  const cubic = ([a,b,c,d],t)=>lerp(lerp(lerp(a,b,t),lerp(b,c,t),t),lerp(lerp(b,c,t),lerp(c,d,t),t),t)
  const guide = (a,b,c,d,e,f,g,h)=>[[a,b],[c,d],[e,f],[g,h]]
  const point = (g,t,r)=> {
    const q=t*(g.length-1), i=Math.max(0, Math.min(g.length-2, Math.floor(q)))
    return lerp(cubic(g[i],r),cubic(g[i+1],r),q-i)
  }
  const edge = (a,b,t0,t1,w0,w1,slope=0)=> {
    const ptAt=(s)=>pt(point(a,b+w0+(w1-w0)*s+slope*Math.sin(s*Math.PI),t0+(t1-t0)*s))
    return [0,.25,.5,.75,1].map(ptAt)
  }
  const curve = (p)=> {
    const q=p.map(a=>a.split(' ').map(Number))
    const mid = (i,j,k)=>pt(q[i].map((x,n)=>x+(q[j][n]-q[k][n])/6))
    return q.slice(1).map((_,i)=>'C'+mid(i,i+1,Math.max(0,i-1))+' '+mid(i+1,i,Math.min(4,i+2))+' '+p[i+1]).join(' ')
  }
  // Gouges follow interpolated petal ribs. Each incision tapers to the edge.
  function flutes(g,n,short=0.19,long=0.84,phase=0) {
    let d='',h=''
    for(let i=1; i<n; i++){
      const t=(i+0.16*Math.sin(i*6.7+phase))/n
      const l=short+(long-short)*(.5+.5*Math.cos(i*4.13+phase))**1.7
      const w=(.51+.31*Math.sin(i*2.9+phase))/n + (i%6===0?.65/n:0)
      const p=edge(g,t,0,l,-w,0,-w*.24), q=edge(g,t,l,0,0,w,w*.27)
      d+='M'+p[0]+curve(p)+curve(q)+'Z'
      if(i%3===1||i%7===0) {
        let length=.075+.16*(.5+.5*Math.cos(i*9.31+phase))
        if (l+length>.95) length*=.37
        const u=edge(g,t+.13/n,.966-length,.966,0,.093/n,-.093/n),
              v=edge(g,t+.13/n,.966,.966-length,.093/n,0,.135/n)
        h+='M'+u[0]+curve(u)+curve(v)+'Z'
      }
    }
    return [cut('Carved shadows',key,d),cut('Edge hatching',key,h)]
  }
  const star=(x,y,w,h)=>cut('Starlight',white,
    'M'+x+' '+(y-h)+'q'+pt([w*.07,h*.96])+' '+pt([w,h])+'q'+pt([-w*.93,h*.04])+' '+pt([-w,h])+'q'+pt([-w*.07,-h*.96])+' '+pt([-w,-h])+'q'+pt([w*.93,-h*.04])+' '+pt([w,-h])+'Z')
  const sky=layer('Evening sky',[
    cut('Waxing moon',white,'M774 288C740 300 731 345 762 368C783 384 813 378 828 356C823 396 771 416 738 389C697 355 719 291 774 288Z'),
    star(802,317,11,18),star(690,382,7,11),star(61,363,8,13),
    star(124,291,5,8),star(786,1002,10,17),star(223,1012,7,12),
    ...[[80,438],[116,328],[165,294],[679,309],[840,422],[723,413],[858,992],[817,964],[266,1004],[178,989]].map(([cx,cy],i)=>circle({name:'Distant light',cx,cy,r:i%2?2.6:1.8,fill:white}))
  ])
  const stem=layer('Stem and leaves',[
    cut('Crooked stem',leaf,'M453 717C339 873 636 846 543 1070L518 1070C599 885 286 885 420 709Z'),
    cut('Stem ridge',key,'M437 735C337 870 621 869 536 1070C610 864 323 871 437 735Z'),
    cut('Left branch',leaf,'M534 1021Q505 935 333 905Q508 922 535 1004Z'),
    cut('Left leaf',leaf,'M470 953C358 913 275 1007 153 915L193 917Q122 900 73 820L104 835Q75 805 46 756Q117 797 181 790L164 808Q213 807 273 828L251 835Q322 843 366 878L337 876Q432 896 470 953Z'),
    cut('Left leaf • veins',key,'M69 779Q199 888 328 900Q391 903 456 946Q384 911 324 908Q165 885 69 779Z '),
    cut('Veinlets',key,'M137 827Q170 841 240 821Q197 842 145 834Z M177 851Q216 861 284 845Q239 867 189 857Z M231 879Q269 871 332 871Q292 865 225 875Z M295 900Q343 889 385 895Q349 890 278 897Z M325 901Q262 912 194 893Q256 918 335 904Z M383 910Q331 929 288 937Q333 934 391 913Z M216 866Q161 867 112 846Q140 870 233 876Z'),
    cut('Leaves • new growth',leaf,'M546 977Q616 808 835 762Q808 783 793 819L813 810Q788 856 721 878L760 877Q687 919 635 909L661 918Q597 919 546 977Z'),
    cut('Right leaf • veins',key,'M564 954C590 899 651 861 720 834Q778 812 816 779Q782 813 734 836C641 878 603 897 564 954Z M627 887Q647 845 692 815Q660 844 636 882Z M689 848Q717 810 749 800Q716 817 699 845Z M594 911Q627 893 706 891Q624 887 607 897Z M645 879Q705 859 746 858Q691 855 662 868Z M729 835Q777 823 791 815Q772 828 712 847Z'),
    cut('Closed leaf',leaf,'M539 1060Q587 969 751 938Q701 959 683 995L680 982Q654 1011 601 1010L609 1014Q582 1013 539 1060Z'),
    cut('Incision',key,'M567 1031Q603 979 718 949Q606 986 567 1031Z')
  ])
  function petal(name,d,g,n,short,long,phase){
    // Keep the original plate name across colorways so the same five paths are easy to compare.
    return layer(name,[cut('Scarlet',ink,d),...flutes(g,n,short,long,phase)])
  }
  const a = petal('Crown • high lobe',
    'M428 696C310 654 135 502 161 400Q163 390 179 389C165 355 199 362 205 344C208 337 219 331 231 333Q241 313 278 322Q302 301 324 314Q354 286 383 306C394 295 426 303 429 315Q462 316 479 336C493 354 503 347 518 370C535 396 495 576 428 696Z',[
    guide(428,696,374,674,154,480,171,400),guide(428,696,359,610,224,461,219,349),guide(428,696,380,551,291,462,301,323),guide(428,696,419,536,355,449,377,315),guide(428,696,450,596,409,435,439,327),guide(428,696,478,612,513,474,505,374)
  ],41,.31,.82,1)
  const b = petal('Crown • curl',
    'M423 687C329 561 399 342 492 302Q496 316 484 329Q516 278 555 281Q578 262 596 290Q616 282 634 308Q655 306 657 330Q685 334 674 355C699 390 625 433 649 475C645 539 542 689 423 687Z',[
    guide(423,687,350,541,442,345,478,322),guide(423,687,390,493,450,408,541,292),guide(423,687,430,512,497,410,591,299),guide(423,687,460,494,597,376,639,326),guide(423,687,534,552,627,473,669,354),guide(423,687,517,628,640,531,641,468)
  ],33,.32,.88,0)
  const c = petal('Wing • west',
    'M449 693C381 560 260 431 148 444Q112 444 117 467Q91 461 80 491Q34 498 44 547C10 569 41 630 54 643Q54 679 94 686Q115 721 162 709Q193 747 217 734C223 768 343 803 449 693Z',[
    guide(449,693,348,534,260,455,153,450),guide(449,693,332,516,227,508,89,494),guide(449,693,361,569,207,514,52,552),guide(449,693,309,634,170,551,45,609),guide(449,693,284,692,236,597,75,668),guide(449,693,308,732,258,646,143,704),guide(449,693,323,798,283,698,223,730)
  ],45,.21,.87,2)
  const e = petal('Wing • east',
    'M413 679C484 547 641 375 754 426Q777 422 785 447Q823 443 821 467Q863 485 844 511Q869 533 858 552C888 582 851 652 834 654Q848 684 805 689Q799 716 758 711Q670 768 594 700C558 759 480 717 413 679Z',[
    guide(413,679,477,558,653,395,750,434),guide(413,679,620,484,691,404,806,460),guide(413,679,668,500,762,495,839,492),guide(413,679,570,605,750,534,854,560),guide(413,679,556,593,705,591,844,625),guide(413,679,569,642,697,676,803,681),guide(413,679,555,710,656,730,743,709)
  ],46,.31,.86,1)
  
  const folds=layer('Fold shadows',[
    cut('Throat • west',key,'M148 444Q254 430 362 577C286 486 197 444 148 444Z'),
    cut('Throat • north',key,'M470 327C387 407 366 518 406 595Q379 456 470 327Z'),
    cut('Throat • east',key,'M652 431Q567 453 535 531Q589 462 652 431Z'),
    cut('Underfold',key,'M159 694Q211 601 356 699L602 638Q687 611 742 703Q673 629 636 647L523 717C276 677 229 606 159 694Z')
  ])
  function pollen() {
    let filaments='',anthers='',beads=''
    const egg=(x,y,rx,ry,a)=> {
      const uv=(u,v)=>pt([x+rx*u*Math.cos(a)-ry*v*Math.sin(a),y+rx*u*Math.sin(a)+ry*v*Math.cos(a)])
      return 'M'+uv(1,0)+'C'+uv(1,.77)+' '+uv(.25,1.12)+' '+uv(-.27,.84)+'C'+uv(-1.13,.81)+' '+uv(-1.2,-.66)+' '+uv(-.78,-.78)+'C'+uv(-.29,-1.21)+' '+uv(1,-1.14)+' '+uv(1,0)+'Z'
    }
    for(let i=0;i<32;i++){
      const a=3.34+i*.089+.010*Math.sin(i*5.29), c=Math.cos(a), s=Math.sin(a)
      const reach=(i%2===0?1.037:.758)+.08*Math.sin(i*4.82)+.045*Math.sin(i*1.73)
      const x=444+214*c*reach, y=644+215*s*reach
      const base=[449+76*c,682+4*c]
      const mid=[x-65*c-23*s,y-78*s-15*c]
      filaments+='M'+pt([base[0]+3*s,base[1]-3*c])+'Q'+pt([mid[0]+2.4*s,mid[1]-2.4*c])+' '+pt([x,y])+'Q'+pt([mid[0]-2.4*s,mid[1]+2.4*c])+' '+pt([base[0]-3*s,base[1]+3*c])+'Z'
      anthers+=egg(x,y,12+2.8*Math.sin(i*3),6.5+1.5*Math.sin(i*5),a+1.15+.62*Math.sin(i*2.8))
      if(i%2===0) beads+=egg(x+30*c+11*s,y+27*s-9*c,2.25+.7*Math.cos(i*4),3.9+Math.sin(i*4),a)
    }
    return [
      cut('Swept filaments',white,filaments),
      cut('Anthers',white,anthers),
      cut('Airborne pollen',white,beads),
      cut('Capsule • shadow',key,'M360 602C363 550 523 547 520 596Q515 639 487 691H403Q365 639 360 602Z'),
      cut('Capsule',leaf,'M369 604C373 576 479 566 516 595Q508 640 473 689L420 693Q385 658 369 604Z'),
      cut('Capsule • cuts',key,'M374 612Q388 631 406 642L427 682Q396 650 374 612Z M402 625L424 672L414 629Z M435 640L444 691L445 632Z M458 632L457 676L472 628Z M482 632L470 684L494 624Z'),
      cut('Capsule • lid',key,'M366 596C366 560 512 550 520 594C520 640 368 646 366 596Z'),
      cut('Radiate crown',leaf,Array.from({length:13},(_,i)=>{
        const t=i*2*Math.PI/13, at=(r,k)=>pt([441+70*r*Math.cos(t+k),597+27*r*Math.sin(t+k)-7*r*Math.cos(t+k)])
        return 'M'+at(.11,0)+'L'+at(.74,-.16)+'Q'+at(1.19,0)+' '+at(.74,.16)+'Z'
      }).join('')),
      cut('Eye',white,egg(441,597,15,9,-.12))
    ]
  }
  const heart=layer('Pollen',[
    cut('Velvet centre',key,'M286 638C319 505 576 478 606 604Q681 687 515 717C360 789 226 710 286 638Z'), ...pollen()
  ])
  const front=petal('Apron • low lobe',
    'M208 646Q262 625 326 670Q362 693 424 672Q445 689 471 677Q484 663 515 661Q567 620 617 639Q642 625 660 647Q725 670 709 697Q682 694 663 720Q670 767 629 785Q610 776 598 799Q597 834 558 832Q532 859 488 848Q463 878 408 852Q375 865 346 837Q305 848 287 809Q242 809 243 781Q210 761 217 739C178 716 237 657 208 646Z',[
    guide(426,677,353,751,278,635,224,651),guide(426,677,328,764,283,636,225,740),guide(426,677,314,795,351,695,268,795),guide(426,677,367,718,389,749,341,832),guide(426,677,416,723,453,752,407,845),guide(426,677,452,764,511,751,500,840),guide(426,677,468,698,572,762,563,823),guide(426,677,556,656,623,694,630,771),guide(426,677,578,630,634,645,700,689)
  ],49,.18,.68,3)
  const type=(name,value,x,y,fontSize,fontFamily,fontWeight,letterSpacing,textAnchor,fill,transform)=>text(value,{
    name,x,y,fontSize,fontFamily,fontWeight,letterSpacing,textAnchor,fill,dominantBaseline:'middle',...(transform?{transform}:{})
  })
  const sans='Inter', mono='IBM Plex Mono'
  return svg({name:'Night Bloom  /  Lisbon • 2027',width:900,height:1200,fill:key},[
    sky,stem,layer('Papaver • midnight',[a,b,c,e,folds,heart,front]),
    layer('Masthead',[
      type('Festival','NIGHT BLOOM',450,98,172,sans,900,'-3.7%','middle',white,'translate(447 0) scale(0.71 1.14) translate(-450 0)'),
      type('Programme','After-dark plant fair',37,222,27,sans,500,'-2%','start',white),
      type('Admission','FREE ENTRY',863,222,24,mono,500,'2%','end',white)
    ]),
    layer('Venue and hours',[
      rect({name:'Rule',x:38,y:1068,width:824,height:2.5,fill:leaf}),
      type('Venue','Lisbon Botanical Garden',36,1130,45,sans,500,'-5%','start',white),
      type('Date','17 MAY 2027',864,1112,26,mono,500,'1%','end',white),
      type('Time','18:00 — 23:00',864,1147,26,mono,500,'1%','end',white)
    ])
  ])
}
