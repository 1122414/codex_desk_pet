import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

// The rig is fitted to the approved front view. Coordinates are in Tab5 display pixels.
const root = path.resolve(process.argv[2] ?? "assets/gemin-local");
const out = path.join(root, "idle");
const W = 384, H = 416, BG = "#e7edf7";
const raw = { width: W, height: H, channels: 4 };
await mkdir(out, { recursive: true });
async function pose(name) {
  return sharp(path.join(root, name)).ensureAlpha().resize(W, H, { fit: "fill" }).raw().toBuffer();
}
const [front, shut] = await Promise.all([pose("front.png"), pose("blink.png")]);
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const smooth = x => { x = clamp(x); return x*x*(3-2*x); };

function eyes(amount) {
  const result = Buffer.from(front);
  for (let y = 145; y < 199; y++) for (let x = 118; x < 250; x++) {
    const cx = x < 184 ? 148 : 222;
    const d = Math.hypot((x-cx)/32, (y-175)/25);
    const mask = 1 - smooth((d-.78)/.22);
    if (!mask) continue;
    const sy = Math.round(182 + (y-182)/.47);
    const mid = amount === .5 && sy >= 155 && sy <= 194;
    const p=(y*W+x)*4, q=((mid ? sy : y)*W+x)*4;
    const feature = mid ? smooth((Math.max(...[0,1,2].map(c=>Math.abs(front[q+c]-shut[q+c])))-14)/34) : 0;
    for (let c=0;c<3;c++) {
      const v=shut[p+c]*(1-feature)+front[q+c]*feature;
      result[p+c]=Math.round(front[p+c]*(1-mask)+v*mask);
    }
  }
  return result;
}
const half = eyes(.5), closed = eyes(1);
function deform(src, step) {
  const theta = step * 2*Math.PI/16;
  const lift = 1-Math.cos(theta), sway = Math.sin(theta-.5)+Math.sin(.5);
  const result = Buffer.alloc(src.length);
  for (let y=0;y<H;y++) for (let x=0;x<W;x++) {
    // Anchor both soles. Let the upper body travel 7.2 display pixels per breath.
    const body = smooth((390-y)/188);
    const tuft = smooth((63-y)/24) * smooth((192-x)/52);
    const sx = 192 + (x-192)/(1+.008*lift*body) - 7*sway*tuft;
    // Reserve headroom for the cowlick while keeping its root attached to the hair.
    const sy = y + 3.6*(lift-1)*body + 3*sway*tuft - 5*smooth((90-y)/56);
    const ox=Math.floor(sx), oy=Math.floor(sy), fx=sx-ox, fy=sy-oy;
    if(ox<0||ox+1>=W||oy<0||oy+1>=H) continue;
    let a=0,r=0,g=0,b=0;
    for(let j=0;j<=1;j++) for(let i=0;i<=1;i++){
      const q=((oy+j)*W+ox+i)*4;
      const w=(i?fx:1-fx)*(j?fy:1-fy)*src[q+3];
      a+=w;r+=w*src[q];g+=w*src[q+1];b+=w*src[q+2];
    }
    if(a){const p=(y*W+x)*4;result[p]=Math.round(r/a);result[p+1]=Math.round(g/a);
      result[p+2]=Math.round(b/a);result[p+3]=Math.round(a);}
  }
  return result;
}

const poses = Array.from({length:16},(_,step)=>deform(front, step));
const halfIn=poses.push(deform(half,8))-1, closedFrame=poses.push(deform(closed,9))-1;
const halfOut=poses.push(deform(half,9))-1;
const timeline = [];
for(let i=0;i<32;i++) {
  if(i===8) { timeline.push([halfIn,80],[closedFrame,240],[halfOut,80]); i++; }
  else timeline.push([i%16,200]);
}
const packed = [];
for(const buf of poses) packed.push(await sharp(buf,{raw}).flatten({background:BG})
  .jpeg({quality:88,chromaSubsampling:"4:4:4"}).toBuffer());
const frames = Buffer.concat(timeline.map(([i])=>poses[i]));
await sharp(frames,{raw:{...raw,height:H*timeline.length,pageHeight:H}})
  .flatten({background:BG}).gif({loop:0,delay:timeline.map(([,ms])=>ms),dither:0,effort:6})
  .toFile(path.join(out,"gemin-idle.gif"));
const lines = ["#pragma once","#include <cstdint>","namespace gemin_idle {"];
for(const [i,jpeg] of packed.entries()) {
  lines.push("constexpr std::uint8_t f"+i+"[] = {");
  for(let j=0;j<jpeg.length;j+=32) lines.push([...jpeg.subarray(j,j+32)].join(",")+",");
  lines.push("};");
}
lines.push("struct Frame { const std::uint8_t* data; std::uint32_t bytes; };",
  "constexpr Frame frames[] = {",...packed.map((b,i)=>"{f"+i+","+b.length+"},"),"};",
  "struct Step { std::uint16_t end; std::uint8_t frame; };","constexpr Step steps[] = {");
let end=0;
for(const [i,ms] of timeline){end+=ms;lines.push("{"+end+","+i+"},");}
lines.push("};","constexpr unsigned cycle_ms = "+end+";",
  "constexpr unsigned closed_frame = "+closedFrame+";","}  // namespace gemin_idle");
await writeFile(path.join(out,"frames.hpp"),lines.join("\n")+"\n");
console.log(packed.length+" poses, "+end+" ms; "+packed.reduce((s,b)=>s+b.length,0)+" JPEG bytes");
