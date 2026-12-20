"use strict";
// This worker receives only image bytes on stdin. No database, network or
// account context. Exit 10/11 mean invalid data / pixel budget. Everything
// else except success is a temporary resource or decoder failure.
const sharp = require("sharp");
sharp.cache(false);
sharp.concurrency(1);
const maxPixels = 16777216;
const options = { animated: true, sequentialRead: true, failOn: "warning", limitInputPixels: maxPixels };

function completeContainer(bytes, format) {
  if (format === "jpeg") return bytes.lastIndexOf(Buffer.from([255, 217])) > 2;
  if (format === "webp") return bytes.length >= 12 && bytes.readUInt32LE(4) + 8 === bytes.length;
  if (format !== "png") return false;
  // A pixel reader can stop at the last scanline even when IEND is missing.
  // The PNG loader only verifies the default image of an APNG.
  for (let i = 8; i + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(i);
    const type = bytes.toString("latin1", i + 4, i + 8);
    i += length + 12;
    if (type === "acTL") return false;
    if (type === "IEND") return !length && i === bytes.length;
  }
  return false;
}

async function run() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 3 * 1024 * 1024) return 10;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const format = process.argv[2]?.split("/")[1];
  if (!completeContainer(bytes, format)) return 10;
  try {
    const pipeline = sharp(bytes, options);
    const meta = await pipeline.metadata();
    if (meta.format !== format || !meta.width || !meta.height) return 10;
    const pages = meta.pages || 1;
    const height = meta.pageHeight || meta.height;
    if (meta.width * height * pages > maxPixels || meta.width * meta.height > maxPixels) return 11;
    if (height * pages !== meta.height) return 10;
    // Demand every frame from the sequential reader. Only the tiny reduced
    // output is materialised. metadata() alone never proves the pixel stream.
    const { info } = await pipeline.resize(8, 8, {
      fit: "fill", kernel: sharp.kernel.linear, fastShrinkOnLoad: true, withoutEnlargement: true,
    }).raw().toBuffer({ resolveWithObject:true });
    if (!info.size || (info.pages || 1) !== pages) return 10;
    return 0;
  } catch (error) {
    const message = String(error?.message ?? "");
    if (/exceeds pixel limit/i.test(message)) return 11;
    if (/out of memory|memory alloc|allocat|bad_alloc|ENOMEM|resource|unable to create|out of space|timed out|EAGAIN|EMFILE|ENOSPC/i.test(message)) return 12;
    return /corrupt|truncat|premature|unexpected end|end of (file|data|stream)|unsupported image|invalid|read error|not enough data|not a valid|libspng|pngload|jpegload|webpload|bad (image|header|huffman)|insufficient image|not a known file format|missing .*marker/i.test(message) ? 10 : 12;
  }
}
run().then(code => { process.exitCode = code; }, () => { process.exitCode = 12; });
