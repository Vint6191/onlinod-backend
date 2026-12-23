'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');

test('CM-02 / AC-02 • recovery-clock is a scoped read, never heartbeats or falls back to the host clock', async (t) => {
  const auth = require('../middleware/auth');
  const prisma = require('../prisma');
  let current = true,
    rejectClock = false,
    reads = 0;
  t.mock.method(auth, 'authRequired', (req, _res, next) => {
    req.auth = { deviceId: 'pc-one', userId: 'user-one', agencyId: 'agency-one' };
    next();
  });
  const device = {
    findFirst: async ({ where, select }) => {
      assert.deepEqual(where, { id: 'pc-one', userId: 'user-one', agencyId: 'agency-one' });
      assert.deepEqual(select, { id: true });
      return current ? { id: where.id } : null;
    },
  };
  const key = require.resolve('../prisma');
  require.cache[key].exports = {
    workerDevice: device,
    $queryRawUnsafe: async (sql) => {
      reads++;
      assert.match(sql, /clock_timestamp\(\)/);
      if (rejectClock) throw new Error('fixture outage');
      return [{ authorityNow: new Date(1750000001234) }];
    },
  };
  const app = express();
  const route = require.resolve('./devices');
  t.after(() => {
    require.cache[key].exports = prisma;
    delete require.cache[route];
  });
  app.use('/api/devices', require('./devices'));
  const srv = app.listen(0, '127.0.0.1');
  t.after(() => srv.close());
  await once(srv, 'listening');
  const read = () => fetch('http://127.0.0.1:' + srv.address().port + '/api/devices/recovery-clock');
  const result = await read();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), { ok: true, dbNowMs: 1750000001234 });
  current = false;
  assert.equal((await read()).status, 403);
  assert.equal(reads, 1);
  current = true;
  rejectClock = true;
  const failed = await read();
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, 'RECOVERY_CLOCK_UNAVAILABLE');
  assert.equal(reads, 2);
});
