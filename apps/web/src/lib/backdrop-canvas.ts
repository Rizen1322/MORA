import { BackdropMotion } from './backdrop-motion.ts';
import { visualFrames } from './visual-frames.ts';

/** Low-resolution software backdrop for GPUs without WebGL2. No cover decoding
 * or readback: uses the already blended artwork colours of the player. */
export function startBackdropCanvas(el:HTMLElement,player:HTMLElement,reaction:()=>number) {
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d',{alpha:false});if(!ctx)return;
  canvas.className='backdrop-canvas-fallback';el.appendChild(canvas);el.classList.add('is-canvas');el.dataset.renderer='canvas';
  const motion=new BackdropMotion();
  let time=0,width=1,height=1,tintWait=0,color='28,74,52';
  const draw=(now:number,dt:number)=>{
    time+=dt*.7;
    const gain=reaction();
    if(gain) motion.sample(now,dt);
    const pulse=motion.pulse(gain);
    tintWait-=dt;if(tintWait<=0){const a=getComputedStyle(document.documentElement).getPropertyValue('--art').trim().split(/\s+/).map(Number);if(a.length===3&&a.every(Number.isFinite))color=a.map(x=>Math.max(0,Math.min(255,Math.round(x)))).join(',');tintWait=.5;}
    ctx.fillStyle='#08130f';ctx.fillRect(0,0,width,height);
    for(let i=0;i<3;i++){
      const x=width*(.5+Math.sin(time*(.16+i*.05)+i*2)*(.3+Math.min(1,motion.mid*gain)*.12)),y=height*(.5+Math.cos(time*.2+i)*.3),r=Math.max(width,height)*(.55+pulse*.20);
      const gradient=ctx.createRadialGradient(x,y,0,x,y,r);gradient.addColorStop(0,`rgba(${color},${.7+pulse*.2})`);gradient.addColorStop(1,`rgba(${color},0)`);ctx.fillStyle=gradient;ctx.fillRect(0,0,width,height);
    }
    player.style.setProperty('--beat',String(Math.round(pulse*100)/100));
  };
  const frames = visualFrames(el, draw, 24, 8);
  const resize=()=>{const r=el.getBoundingClientRect(),scale=Math.min(.4,400/Math.max(1,r.width,r.height));width=canvas.width=Math.max(1,Math.round(r.width*scale));height=canvas.height=Math.max(1,Math.round(r.height*scale));
    if (!document.hidden) draw(performance.now(), 0);};
  const ro=new ResizeObserver(resize);ro.observe(el);resize();
  return { setEnabled: frames.setEnabled, invalidate: () => { tintWait = 0; frames.invalidate(); }, dispose: () => {
    frames.dispose();ro.disconnect();canvas.remove();el.classList.remove('is-canvas');delete el.dataset.renderer;player.style.removeProperty('--beat');
  } };
}
