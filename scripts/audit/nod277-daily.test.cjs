"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { PrismaClient } = require("@prisma/client");
const express = require("express");
const { withFixtureAuthorities } = require("../test-support/phase2-postgres-integration-authority");
const { install } = require("../database/install-conversation-stores");
const { DialogRepository } = require("../../src/services/conversation-storage/dialog-repository");
const { runtime } = require("../../src/services/conversation-storage/runtime");
const c = require("../../src/services/conversation-storage/common");

const native = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
const day = "2026-12-14", next = "2026-12-15", period = { startDate: day, endDate: day };
const first = day+"T00:00:00.000Z", second = day+"T10:00:00.000Z", last = day+"T23:59:59.999Z";
const dialogId = "42";

// A separate disposable database exercises the real readiness check and HTTP
// route, including creator resolution in Core and the production Dialogs driver.
test("DM-04 | native PostgreSQL and HTTP daily snapshot", {
  skip: !native && "Requires a migrated, local Core test database and CREATEDB",
}, async t => {
  const url = new URL(native);
  assert.ok(["localhost","127.0.0.1","[::1]"].includes(url.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(url.pathname));
  process.env.DATABASE_URL = url.href;
  const db = require("../../src/prisma");
  const name = "onlinod_test_daily_" + randomUUID().replaceAll("-", "");
  await db.$executeRawUnsafe("CREATE DATABASE " + name);
  url.pathname = "/" + name;
  process.env.DIALOGS_DATABASE_URL = url.href;
  url.pathname += "_unused";
  process.env.CRM_DATABASE_URL = url.href;
  const api = runtime(), writer = new PrismaClient({ datasourceUrl: process.env.DIALOGS_DATABASE_URL });
  let server;
  t.after(async () => {
    server?.close();
    await Promise.all([api.db.dialogs.$disconnect(), api.db.crm.$disconnect(), writer.$disconnect()]);
    try { await db.$executeRawUnsafe("DROP DATABASE " + name); } finally { await db.$disconnect(); }
  });
  await install(writer, "dialogs");
  const repo = new DialogRepository(writer);
  const agencyId = randomUUID(), userId = randomUUID(), deviceId = randomUUID();
  const models = ["127","128","129"].map(platformCreatorId => ({
    agencyId, creatorId: randomUUID(), platformCreatorId, deviceId, scopeId: c.scopeId(agencyId,platformCreatorId),
  }));
  const membership = await withFixtureAuthorities(db, { team: true, creator: true }, async tx => {
    await tx.agency.create({ data: { id: agencyId, name: "DM-04" } });
    await tx.user.create({ data: { id: userId, email: userId+"@example.test", passwordHash: "fixture" } });
    const member = await tx.agencyMember.create({ data: { agencyId, userId, role: "OWNER", roleKey: "owner", assignedCreators: "all" } });
    await tx.workerDevice.create({ data: { agencyId, userId, id: deviceId } });
    await tx.creatorAccount.createMany({ data: models.map(({creatorId,platformCreatorId}) => ({
      agencyId, id: creatorId, remoteId: platformCreatorId, displayName: creatorId, status: "READY",
    })) });
    return member;
  });
  const app = express();
  app.use(express.json());
  app.use((req,res,next) => {
    req.auth = { userId, agencyId, deviceId, membership, memberId: membership.id, accessEpoch: membership.accessEpoch };
    next();
  });
  app.use("/api/conversation",require("../../src/routes/conversation-storage"));
  server = app.listen(0,"127.0.0.1");
  await once(server,"listening");
  async function http(ctx, range = period) {
    const response = await fetch("http://127.0.0.1:"+server.address().port+"/api/conversation/creators/"+ctx.creatorId+"/call", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "readModels", method: "getDailyMessageMetricsRows", args: [range] }),
    });
    const body = await response.json();
    assert.equal(response.status,200,JSON.stringify(body).slice(0,300));
    return body.value;
  }
  function message(ctx,messageId,createdAt,priceCents,providerOpened=true,sender="creator") {
    return { creatorId: ctx.creatorId, dialogId, messageId, createdAt, sender, mediaIds: [], text: "",
      source: "full_scan", priceCents, providerOpened };
  }
  for (const ctx of models) {
    await repo.scope(ctx);
    await writer.$executeRawUnsafe("UPDATE dialog_archive_scope SET collection_from='2026-12-01' WHERE scope_id=$1",ctx.scopeId);
    await repo.commitScanPage(ctx,{ dialogId, statePatch: {}, messages: [
      message(ctx,"1",first,1001),message(ctx,"2",second,398),
    ] });
  }

  for (const [label,ctx,read] of [
    ["Prisma",models[0],ctx => api.models.getDailyMessageMetricsRows(ctx,period)],
    ["HTTP",models[1],http],
  ]) await t.test(label+" | grouped totals, storage and coverage from one statement during commit", async t => {
    const b = { ...ctx, deviceId: "pc-b" };
    const observation = await repo.beginObservation(b,{ dialogId }), episode = observation.observedAt;
    await repo.markState(b,{ dialogId, storageEpoch: observation.storageEpoch, expectedEpisode: null,
      patch: { scanStartedAt: episode, scanMode: "full", scanHasMore: true, fullScanGeneration: "1" } });
    const before = await read(ctx);
    const commit = () => repo.commitScanPage(b,{
      dialogId, messages: [{ ...message(ctx,"3",last,237), observation }],
      frontier: { observation, episode, cursor: null, nextCursor: null, knownPage: null, boundary: "end" },
      statePatch: { fullScanDone: true, scanHasMore: false, scanMode: null },
    },c.newCommandId());
    // Pause PC A after PostgreSQL has returned the grouped data. Commit on
    // PC B before allowing A to request any remaining data for this response.
    const client = api.models.db;
    let calls = 0, during;
    api.models.db = { async $queryRawUnsafe(...args) {
      const result = await client.$queryRawUnsafe(...args);
      if (++calls === 1) await commit();
      return result;
    }};
    try { during = await read(ctx); } finally { api.models.db = client; }
    const after = await read(ctx);
    for (const [value,n,cents,newest,incomplete] of [[before,2,1399,second,1],[after,3,1636,last,0]]) {
      assert.equal(value.rows.length,1);
      assert.equal(value.totalRows.length,1);
      assert.deepEqual(value.totalRows[0],{ ...value.rows[0], date: null });
      const row = value.rows[0];
      assert.deepEqual([row.date,Number(row.total_messages),Number(row.ppv_purchased),Number(row.ppv_purchased_cents)],
        [day,n,n,cents]);
      assert.deepEqual(value.coverageRows,value.storageRows);
      const [storage] = value.storageRows;
      assert.deepEqual([Number(storage.known_dialogs),Number(storage.incomplete_dialogs),Number(storage.messages_indexed),
        storage.oldest_message_at,storage.newest_message_at],[1,incomplete,n,first,newest]);
    }
    assert.deepEqual(during.totalRows[0],{ ...during.rows[0], date: null });
    t.diagnostic(JSON.stringify({ calls, day: during.rows[0].ppv_purchased_cents,
      total: during.totalRows[0].ppv_purchased_cents, coverage: during.coverageRows[0] }));
    assert.deepEqual(during,before);
    assert.equal(calls,1);
  });

  await t.test("HTTP | UTC period, rollback, range-wide DISTINCT, unknowns, empty day and model isolation", async () => {
    const ctx = models[2], midnight = next+"T00:00:00.000Z";
    const baseline = await http(ctx);
    await assert.rejects(writer.$transaction(async tx => {
      await tx.$executeRawUnsafe("UPDATE dialog_archive_day SET purchased_cents=0 WHERE scope_id=$1",ctx.scopeId);
      await tx.$executeRawUnsafe("UPDATE dialog_archive_thread SET stats='{}' WHERE scope_id=$1",ctx.scopeId);
      assert.deepEqual(await http(ctx),baseline);
      throw new Error("rollback");
    }), /rollback/);
    assert.deepEqual(await http(ctx),baseline);
    await repo.commitScanPage(ctx,{ dialogId, statePatch: {}, messages: [
      message(ctx,"3",midnight,237),message(ctx,"4",midnight,null),message(ctx,"5",midnight,300,null),
      message(ctx,"6",second,null,null,"user"),message(ctx,"7",midnight,null,null,"user"),
    ] });
    const empty = await http(ctx,{ startDate: "2026-12-13", endDate: "2026-12-13" });
    assert.deepEqual(empty.rows,[]);
    assert.equal(Number(empty.totalRows[0].ppv_purchased_cents),0);
    assert.equal(Number(empty.storageRows[0].messages_indexed),7);
    const one = await http(ctx);
    assert.equal(Number(one.totalRows[0].ppv_purchased_cents),1399);
    assert.deepEqual(one.totalRows[0],{ ...one.rows[0], date: null });
    const both = await http(ctx,{ startDate: day, endDate: next });
    assert.deepEqual(both.rows.map(r => [r.date,Number(r.total_messages),Number(r.ppv_purchased_cents),Number(r.unknown_count)]),
      [[day,3,1399,0],[next,4,237,2]]);
    const [row] = both.totalRows;
    assert.deepEqual([Number(row.unique_dialogs),Number(row.unique_incoming_fans),Number(row.unique_outgoing_fans)],[1,1,1]);
    assert.deepEqual([Number(row.ppv_purchased_cents),Number(row.unknown_count),row.revenue_complete,row.revenue_unavailable_reason],
      [1636,2,false,"UNKNOWN_PRICE_OR_OPENING"]);
  });
});
