"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { prepareAvatar } = require("./avatar-asset-service");
const decoder = require("./avatar-image-decode");
const png = (width, height) => sharp({create:{width,height,channels:3,background:"#4396ff"}}).png().toBuffer();
const payload = (bytes,type="png") => ({dataBase64:bytes.toString("base64"),mimeType:"image/"+type});
const invalid = { code:"AVATAR_INVALID",status:400 };
function frames(n) {
  const length=1024*1024*3;
  const pixels=Buffer.alloc(length*n);
  for (let i=0;i<n;i++) pixels.fill((i*59)%256,i*length,(i+1)*length);
  return sharp(pixels,{raw:{width:1024,height:1024*n,pageHeight:1024,channels:3}}).webp({loop:0}).toBuffer();
}
test("ST-11 | strict decode rejects truncated JPEG with readable dimensions and final EOI",async()=>{
  const pixels=Buffer.alloc(512*512*3);
  for (let i=0;i<pixels.length;i++) pixels[i]=(Math.imul(i,31) ^ (i>>>4))&255;
  const jpeg=await sharp(pixels,{raw:{width:512,height:512,channels:3}}).jpeg().toBuffer();
  const cut=Buffer.concat([jpeg.subarray(0,Math.floor(jpeg.length*.75)),jpeg.subarray(-2)]);
  assert.equal((await sharp(cut).metadata()).width,512);
  await assert.rejects(prepareAvatar(payload(cut,"jpeg")),invalid);
  assert.deepEqual(await prepareAvatar(payload(jpeg,"jpeg")),jpeg);
  await assert.rejects(prepareAvatar(payload(jpeg,"webp")),invalid);
});
test("ST-11 | PNG, WebP, magic bytes, mismatched MIME and removal",async()=>{
  const bytes=await png(8,8);
  assert.equal(await prepareAvatar({dataBase64:null,mimeType:null}),null);
  await assert.rejects(prepareAvatar(payload(bytes.subarray(0,8))),invalid);
  await assert.rejects(prepareAvatar(payload(bytes.subarray(0,-3))),invalid);
  await assert.rejects(prepareAvatar(payload(bytes,"jpeg")),invalid);
  const webp=await sharp(bytes).webp().toBuffer();
  await assert.rejects(prepareAvatar(payload(webp.subarray(0,-5),"webp")),invalid);
  assert.deepEqual(await prepareAvatar(payload(webp,"webp")),webp);
});
test("ST-11 | inclusive PNG pixel boundary and immediate busy admission without queuing",async()=>{
  const bytes=await png(4096,4096), body=payload(bytes);
  const order=[];
  const first=prepareAvatar(body).finally(()=>order.push("first"));
  await assert.rejects(prepareAvatar(body),{code:"AVATAR_BUSY",status:503});
  assert.deepEqual(order,[]);
  assert.deepEqual(await first,bytes);
  await assert.rejects(prepareAvatar(payload(await png(4096,4097))),{code:"AVATAR_PIXEL_LIMIT",status:400});
});
test("ST-11 | animated WebP counts the canvas of every frame, including the last",async()=>{
  const valid=await frames(16);
  assert.equal((await sharp(valid).metadata()).pages,16);
  assert.deepEqual(await prepareAvatar(payload(valid,"webp")),valid);
  const extra=await frames(17);
  await assert.rejects(prepareAvatar(payload(extra,"webp")),{code:"AVATAR_PIXEL_LIMIT",status:400});
  const truncated=Buffer.from(valid.subarray(0,-320));
  truncated.writeUInt32LE(truncated.length-8,4);
  await assert.rejects(prepareAvatar(payload(truncated,"webp")),invalid);
});
test("ST-11 | watchdog actually terminates native child and frees one slot",async()=>{
  const bytes=await png(32,32);
  await assert.rejects(decoder.validate(bytes,"image/png",1),{code:"AVATAR_DECODE_TIMEOUT",status:503});
  await decoder.validate(bytes,"image/png");
});
test("ST-11 | three MiB including legal comment segments is valid, one byte over rejected",async()=>{
  const image=await sharp(await png(8,8)).jpeg().toBuffer(), limit=3*1024*1024;
  const parts=[image.subarray(0,2)];
  for(let left=limit-image.length;left>0;){
    const size=Math.min(left,64000);
    const comment=Buffer.alloc(size,32);
    comment.writeUInt16BE(0xfffe);comment.writeUInt16BE(size-2,2);
    parts.push(comment);
    left-=size;
  }
  const full=Buffer.concat([...parts,image.subarray(2)]);
  assert.equal(full.length,limit);
  assert.equal((await prepareAvatar(payload(full,"jpeg"))).length,limit);
  await assert.rejects(prepareAvatar(payload(Buffer.concat([full,Buffer.alloc(1)]),"jpeg")),invalid);
});
