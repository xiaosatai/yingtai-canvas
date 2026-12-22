"""Optional printmaking source for the built-in sample board. Python + Pillow + NumPy."""
from pathlib import Path
from PIL import Image, ImageDraw
import numpy as np
import random, math

out=Path(__file__).resolve().parent.parent/'server'/'samples'
out.mkdir(exist_ok=True)

def paint(which, seed, w, h, tones):
    r=random.Random(seed); rnd=np.random.default_rng(seed)
    c=['#'+s for s in tones.split()]
    im=Image.new('RGB',(w,h),c[0]); d=ImageDraw.Draw(im)
    def pt(x,y): return round(w*x), round(h*y)
    def poly(xy,t): d.polygon([pt(x,y) for x,y in xy],fill=c[t])
    def line(xy,t,s=1): d.line([pt(x,y) for x,y in xy],fill=c[t],width=max(1,int(s*w/1000)))
    def oval(x,y,rx,ry,t): d.ellipse([pt(x-rx,y-ry),pt(x+rx,y+ry)],fill=c[t])
    def fib(n, scale=1):
        u=np.linspace(0,1,n); a=np.zeros(n)
        for j in [7,19,43,112,321,729]: a+=np.interp(u,np.linspace(0,1,j),rnd.standard_normal(j))*scale*(7/j)**.78
        return a
    def ridge(points,t,rough=.008):
        a,b=zip(*points); x=np.linspace(a[0],a[-1],700); y=np.interp(x,a,b)+fib(len(x),rough)
        poly([(a[0],1),*zip(x,y),(a[-1],1)],t); return x,y
    def grad(start,end,a,b):
        pix=lambda i:np.array([int(c[i][j:j+2],16) for j in (1,3,5)])
        for i,bgr in enumerate(np.linspace(pix(a),pix(b),int(h*(end-start))+2)):
            v=int(h*start)+i; d.line((0,v,w,v),fill=tuple(bgr.astype(int)))
    ocean=which=='ocean'; sun=which=='sun'
    horizon=.557 if ocean else .59
    grad(0,horizon,0,1)
    sx,sy,sr=(.64,.304,.09) if ocean else ((.39,.41,.142) if sun else (.69,.323,.067))
    oval(sx,sy,sr,sr*w/h,2)
    # Tapered layers of cloud, printed with narrow dry brush strokes.
    for j in range(16):
        x=r.uniform(-.08,1.08); y=r.uniform(.04,.47); length=r.uniform(.05,.43); ht=r.uniform(.002,.019)
        if abs(x-sx)<.17 and abs(y-sy)<.13: continue
        curve=fib(95,ht*.29); a=[]
        for i in range(95):
            k=i/94; a.append((x+length*(k-.5), y-(ht+curve[i])*math.sin(k*math.pi)**2))
        poly([*a,(x-length*.27,y+ht*.06)],3); line([(x-length*.34,y+ht*.3),(x+length*.7,y+ht*.3)],3)
    for i in range(4):
        k=1 if i%2 else -1
        ridge([(j/9,horizon-(4-i)*.033+.038*math.sin(j*1.5+i*2)+k*.063*(j/9-.5)) for j in range(10)],4+i,.009)
    if not sun:
        grad(horizon,1,8,9)
        for i in range(3500):
            y=r.random()**2; x=r.random(); size=r.uniform(.0003,.017)*(.34+y*1.8)
            near=abs(x-sx)<.016+r.random()*.13*(y+.28)
            t=r.choice([1,2,3]) if near else r.choice([8,8,9,9,6,3]);
            line([(x-size,horizon+y*(1-horizon)),(x+size,horizon+y*(1-horizon))],t, .45+1.3*y)
        for i in range(3):
            y=horizon+.038+i*.041; edge=.43-i*.12
            x=np.linspace(0,edge,250); Y=y-(edge-x)*.36+fib(250,.008)
            poly([(0,y),*zip(x,Y),(edge,y)],6+i if i<2 else 10)
        for i in range(2):
            y=horizon+.043+i*.067; edge=.72+i*.12
            x=np.linspace(edge,1,190); Y=y-(x-edge)*.41+fib(190,.009)
            poly([(edge,y),*zip(x,Y),(1,y)],6+i)
        # Tiny lateen rig with lit canvas and an ink-dark hull.
        def boat(x,y,a):
            poly([(x-a*.5,y),(x+a*.5,y),(x+a*.28,y+a*.086),(x-a*.37,y+a*.086)],11)
            line([(x,y),(x,y-a*1.5)],11,1.2)
            poly([(x-a*.043,y-a*1.35),(x-a*.54,y-a*.156),(x-a*.043,y-a*.098)],3)
            poly([(x+a*.034,y-a*1.1),(x+a*.37,y-a*.19),(x+a*.034,y-a*.12)],2)
            for i in range(28):
                v=r.random(); u=x+r.uniform(-.34,.32)*a; line([(u,y+v*a*.94),(u+a*.092,y+v*a*.94)],r.choice([3,6,2]))
        boat(.61,.713,.062 if ocean else .052); boat(.77,.606,.018)
    def fir(x,y,a,t):
        shift=r.uniform(-.12,.12)*a
        line([(x,y),(x+shift,y-a)],t,max(1,a*17))
        for j in range(18):
            k=(j+.08)/20; wid=a*k*r.uniform(.12,.26)*h/w
            px=x+shift*(1-k); py=y-a+a*k
            poly([(px,py-.095*a),(px-wid,py+.082*a),(px,py+.06*a),(px+wid*.92,py+.13*a)],t)
    if sun:
        for i in range(4):
            x,y=ridge([(k/10,.572+.101*i+.124*math.sin(3.6*(k/10)+i*2.1)) for k in range(11)],(8,9,10,11)[i],.011)
            for j in range(0,len(x),2): fir(x[j],y[j]+.006,r.uniform(.009,.024)*(1+i*.74),(8,9,10,11)[i])
    else:
        for i,t in enumerate((7,10,11)):
            x,y=ridge([(0,.64+i*.09),(.13,.74+i*.075),(.33,.88+i*.065),(.61,.99+i*.081),(.86,.86+i*.12),(1,.765+i*.083)],t,.018)
            for j in range(0,len(x),2):
                a=r.uniform(.007,.038)+max(0,.34-x[j])*.25*r.random();fir(x[j],y[j]+.01,a,t)
        if ocean:
            for x,y,a in [(.004,.82,.69),(.086,.75,.38),(.15,.84,.33),(.214,.87,.225),(.969,.859,.215),(.945,.9,.16)]: fir(x,y,a,11)
    for x,y,s in [(.36,.275,.014),(.31,.291,.01),(.393,.241,.008),(.43,.26,.004),(.332,.319,.005)]:
        line([(x-s,y-s*.36),(x-s*.35,y-s*.3),(x,y),(x+s*.27,y-s*.34),(x+s,y-s*.72)],10,s*130)
    a=np.array(im).astype(np.float32)
    for scale,f in [(1,6.7),(2,4.6),(5,2.8),(17,1.7),(47,1.5)]:
        grain=rnd.standard_normal((h//scale,w//scale)).astype(np.float32)
        a+=np.array(Image.fromarray(grain).resize((w,h)))[:,:,None]*f
    Image.fromarray(a.clip(0,255).astype(np.uint8)).save(out/f'sample-{which}.webp',quality=85)

paint('ocean',170,1440,1280,'8ABAC6 FFD298 F0633B FFE7B3 E8AC83 C78269 577885 265369 77B0AC 145062 113B4C 0A2738')
paint('hills',70,1440,840,'4D8096 F2CDA1 FFE8B0 D1DCCF 99A9A3 69959F 386886 204962 78A6BB 315674 173953 102D42')
paint('sun',112,1440,840,'E97D53 F7CC84 FFE891 F9CA85 E8935C DB6340 B33F32 893A34 A4362A 7E2927 54202A 2D1B2C')
