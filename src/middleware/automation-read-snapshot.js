"use strict";

// Stamp the beginning of each read, never its completion. A slow older
// request can finish last. Microsecond tie-breaks also work within one ms.
// This is an ordering hint for views, never a command / database CAS token.
let last = 0;
function automationReadSnapshot(req, res, next) {
  if (req.method !== "GET") return next();
  const now = Date.now();
  last = Math.max(last + 1, now * 1000);
  const readSnapshot = { serverNow: new Date(now).toISOString(), revision: last };
  const send = res.json.bind(res);
  res.json = body => {
    if (res.statusCode !== 200 || !body || typeof body !== "object" || Array.isArray(body) || body.ok === false)
      return send(body);
    return send({ ...body, readSnapshot });
  };
  return next();
}
module.exports = { automationReadSnapshot };
