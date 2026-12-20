"use strict";
const childProcess = require("node:child_process");
const path = require("node:path");
const { fail } = require("./management-command-contract");

const DEFAULT_DEADLINE_MS = 10000;
let busy = false;
const unavailable = () => fail("AVATAR_UNAVAILABLE", "Photo verification is temporarily unavailable. Please retry.", 503);
function assertAvailable() {
  if (busy) throw fail("AVATAR_BUSY", "Photo verification is busy. Please retry.", 503);
}

// Isolate native work so even a stalled libvips call can be stopped. No work
// queue: release the slot only when the old worker is actually gone.
async function validate(bytes, mime, timeoutMs = DEFAULT_DEADLINE_MS) {
  assertAvailable();
  busy = true;
  const deadline = performance.now() + timeoutMs;
  try {
    await new Promise((resolve, reject) => {
      let child;
      try {
        child = childProcess.spawn(process.execPath, [path.join(__dirname, "avatar-image-worker.cjs"), mime], {
          windowsHide: true,
          stdio: ["pipe", "ignore", "ignore"],
          env: { MALLOC_ARENA_MAX:"2", VIPS_CONCURRENCY:"1", UV_THREADPOOL_SIZE:"1",
            ...(process.env.SystemRoot ? {SystemRoot: process.env.SystemRoot} : {}) },
        });
      } catch { return reject(unavailable()); }
      let expired = false, broken = false, timer;
      const stop = () => { if (child.pid && child.exitCode == null) child.kill("SIGKILL"); };
      const check = () => {
        const left = deadline - performance.now();
        if (left > 0) timer = setTimeout(check, Math.ceil(left));
        else { expired = true; stop(); }
      };
      child.on("error", () => { broken = true; });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (expired || performance.now() >= deadline)
          return reject(fail("AVATAR_DECODE_TIMEOUT", "Photo verification timed out. Please retry.", 503));
        if (broken || signal) return reject(unavailable());
        if (code === 0) return resolve();
        if (code === 10) return reject(fail("AVATAR_INVALID", "The photo is incomplete or cannot be decoded.", 400));
        if (code === 11) return reject(fail("AVATAR_PIXEL_LIMIT", "Maximum 16,777,216 pixels across all frames.", 400));
        reject(unavailable());
      });
      child.stdin.on("error", () => { broken = true; stop(); });
      check();
      if (!expired) child.stdin.end(bytes);
    });
  } finally { busy = false; }
}
module.exports = { validate, assertAvailable };
