"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { hashCanonicalJson } = require("./realtime-receipt-hash");

const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
test("AC-01/02 PostgreSQL and HTTP recovery on a disposable test database", { skip: !url }, async t => {
  assert.match(url, /^postgres(?:ql)?:\/\/(?:[^/@]+@)?(?:127\.0\.0\.1|localhost)(?::\d+)?\/[^/?]*test/i);
  process.env.DATABASE_URL = url;
  const db = require("../prisma");
  t.after(() => db.$disconnect());
  const agencyId = randomUUID(), creatorId = randomUUID(), userId = randomUUID(), deviceId = randomUUID();
  const memberId = "member-" + agencyId, authorizationSessionId = randomUUID();
  await require("../../scripts/audit/analytics-traffic/fixture.cjs").scope(db, { agencyId, creatorId, userId });
  const membership = await db.agencyMember.findUniqueOrThrow({ where: { id: memberId } });
  const { accessEpoch } = membership;
  const now = await require("./db-time-authority-service").dbAuthorityNow({ db });
  await db.workerDevice.create({ data: { id: deviceId, userId, agencyId, lastSeenAt: now } });
  await db.$transaction(async tx => {
    await require("./authorization-history-write-contract").authorizeAuthorizationHistoryPublisher(tx);
    await tx.refreshSession.create({ data: { userId, deviceId, agencyId, authorizationSessionId, tokenHash: randomUUID(), expiresAt: new Date(+now+3600000) } });
  });
  await db.deviceCreatorBinding.create({ data: { agencyId, deviceId, creatorId, lastSeenAt: now, accessEpoch, realtimeReady: true } });
  const express = require("express");
  const app = express();
  app.use(express.json(), (req,res,next) => {
    req.auth = { agencyId, deviceId, userId, memberId, membership, authorizationSessionId };
    next();
  });
  app.use("/api/stats", require("../routes/stats"));
  app.use("/api/telemetry", require("../routes/telemetry"));
  const server = app.listen(0, "127.0.0.1");
  await require("node:events").once(server, "listening");
  t.after(() => server.close());
  const post = async (path, payload, status=200) => {
    const requestId = randomUUID();
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method: "POST", headers: {"content-type":"application/json"},
      body: JSON.stringify(path.endsWith("current-authorized") || path.endsWith("/live")
        ? { deviceId, ...payload } : { deviceId, recoveryVersion: 1, requestId, ...payload }),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    const value = JSON.parse(text);
    if (status === 200 && !path.endsWith("current-authorized") && !path.endsWith("/live")) {
      assert.equal(value.requestId, requestId);
      assert.equal(value.recoveryVersion, 1);
      assert.ok(value.dbNowMs > 0);
    }
    return value;
  };

  await t.test("AC-01 digest, prefix, read-only subscription decisions, receipt retirement and replay boundary", async () => {
    const live = "/api/stats/creators/" + creatorId + "/notifications/live";
    const sessionId = randomUUID(), id = hashCanonicalJson([creatorId,deviceId,sessionId]);
    const capturedAt = now.toISOString(), event = { eventType: "subscription", notificationId:"sub", occurredAt:capturedAt };
    const input = { observedAt:capturedAt, batchId:randomUUID(), subscriptionOutcomeVersion:1, events:[event],
      delivery:{version:1,sessionId,entries:[{seq:1,capturedAt}]} };
    const read = () => post(live + "-status",input);
    assert.equal((await read()).items[0].status,"UNKNOWN");
    assert.equal(await db.creatorRealtimeSession.count({where:{id}}),0);
    assert.equal(await db.creatorLiveSync.count({where:{creatorId}}),0);
    await db.creatorLiveSync.create({data:{creatorId,agencyId}});
    await db.creatorRealtimeSession.create({data:{id,agencyId,creatorId,deviceId,memberId,accessEpoch,incarnation:sessionId,capturedSeq:2n}});
    assert.equal((await read()).items[0].status,"ABSENT");
    await post(live+"-status",{...input,deviceId:randomUUID()},403);
    await post(live+"-status",{...input,requestId:"not-an-id"},400);
    await post(live+"-v3",{...input,recoveryVersion:2},400);
    await db.creatorRealtimeSession.update({where:{id},data:{ackedSeq:1n}});
    assert.equal((await read()).items[0].status,"UNKNOWN");
    await db.creatorRealtimeReceipt.create({data:{sessionId:id,seq:1n,digest:hashCanonicalJson([event,capturedAt]),capturedAt:now}});
    assert.equal((await read()).items[0].status,"UNKNOWN");
    const outcome = {deliverySeq:1,identityKey:"notification:sub",status:"REJECTED",observationId:"observation",canonicalEventId:null,canonicalAmountCents:null,moneyConflict:false,reasonCode:"TEST"};
    await db.creatorRealtimeReceipt.updateMany({where:{sessionId:id},data:{subscriptionOutcome:outcome}});
    const ack = await post(live + "-v3",input);
    assert.equal(ack.deliveryAck.throughSeq,1);
    assert.deepEqual(ack.subscriptionOutcomes.items,[outcome]);
    assert.equal((await post(live + "-status",{...input,events:[{...event,notificationId:"mutated"}]})).items[0].status,"REJECTED");
    input.events.push({...event,notificationId:"b"});
    input.delivery.entries.push({seq:2,capturedAt});
    const split = await read();
    assert.deepEqual(split.items.map(x=>x.status),["ACKED","ABSENT"]);
    assert.equal(split.deliveryAck.throughSeq,1);
    assert.equal((await post(live + "-v3",input,409)).code,"LIVE_DELIVERY_REPLAY_BOUNDARY");
    assert.equal(await db.creatorRealtimeReceipt.count({where:{sessionId:id}}),1);
  });

  await t.test("AC-01 loss of ordinary ACK A, then A+B, only B reaches fact processing on v3", async () => {
    const live = "/api/stats/creators/" + creatorId + "/notifications/live";
    const sessionId = randomUUID(), id = hashCanonicalJson([creatorId,deviceId,sessionId]);
    const capturedAt = now.toISOString();
    const tip = (name) => ({ eventType:"tip", notificationId:name, occurredAt:capturedAt,
      fanId:"3653", currency:"USD", amountCents:1200 });
    const A = tip("ac284-a"), B = tip("ac284-b");
    const payload = (seq, ...events) => ({ observedAt:capturedAt, batchId:randomUUID(), events,
      delivery:{version:1,sessionId,entries:events.map((_,i) => ({seq:seq+i,capturedAt}))} });
    await post(live,payload(1,A)); // Desktop loses this ACK.
    const first = await db.creatorTip.findFirstOrThrow({where:{creatorId,externalNotificationId:A.notificationId}});
    const combined = payload(1,A,B);
    const status = await post(live+"-status",combined);
    assert.deepEqual(status.items.map(x=>x.status),["ACKED","ABSENT"]);
    assert.equal(status.deliveryAck.throughSeq,1);
    const rejected = await post(live+"-v3",combined,409);
    assert.equal(rejected.code,"LIVE_DELIVERY_REPLAY_BOUNDARY");
    assert.equal(rejected.deliveryAck.throughSeq,1);
    const second = payload(2,B);
    const receipts = await Promise.all([post(live+"-v3",second),post(live+"-v3",second)]);
    assert.ok(receipts.every(value => value.deliveryAck.throughSeq === 2));
    assert.equal(receipts.filter(value => value.results?.length).length,1);
    assert.deepEqual(await db.creatorTip.findFirstOrThrow({where:{id:first.id}}),first);
    assert.equal(await db.creatorTip.count({where:{creatorId}}),2);
    const batches = await db.analyticsIngestBatch.findMany({where:{creatorId},select:{receivedRows:true}});
    assert.deepEqual(batches.map(row=>row.receivedRows),[1,1]);
    assert.equal(await db.creatorRealtimeReceipt.count({where:{sessionId:id}}),2);
  });

  await t.test("AC-01 source v2 needs both durable repair markers and never schedules work from status", async () => {
    const live = "/api/stats/creators/" + creatorId + "/notifications/live";
    const sessionId = randomUUID(), id = hashCanonicalJson([creatorId,deviceId,sessionId]);
    const capturedAt = now.toISOString(), normalizerVersion = "notification-source-v2";
    const event = {normalizerVersion, notificationObservation:{normalizerVersion,category:"tips",identityKey:"notification:old"}};
    const input = { observedAt:capturedAt,batchId:randomUUID(),normalizerUpgradeProtocol:1,subscriptionOutcomeVersion:1,events:[event],
      delivery:{version:1,sessionId,entries:[{seq:1,capturedAt}]} };
    await db.creatorRealtimeSession.create({data:{id,agencyId,creatorId,deviceId,memberId,accessEpoch,incarnation:sessionId,capturedSeq:1n,ackedSeq:1n}});
    await db.creatorRealtimeReceipt.create({data:{sessionId:id,seq:1n,digest:hashCanonicalJson([event,capturedAt]),capturedAt:now}});
    const markers = ["notifications","financial"].map(stream => ({
      id: "notifupgrade_" + stream + "_" + hashCanonicalJson([creatorId,id,1,normalizerVersion,"notification-source-v3"]),
      agencyId,creatorId,stream,reason:stream==="financial"?"FINANCIAL_PROOF_ADOPTION_FULL":"NOTIFICATION_NORMALIZER_UPGRADE",gapFrom:now,targetAt:now,policyVersion:2,status:"PENDING",
    }));
    await db.creatorRecoveryIntent.create({data:markers[0]});
    assert.equal((await post(live+"-status",input)).items[0].status,"UNKNOWN");
    assert.equal(await db.creatorRecoveryIntent.count({where:{id:markers[1].id}}),0);
    await db.creatorRecoveryIntent.create({data:markers[1]});
    const proof = await post(live+"-status",input);
    assert.equal(proof.items[0].status,"ACKED");
    assert.equal(proof.normalizerUpgrade.status,"REPAIR_QUEUED");
    assert.deepEqual((await post(live+"-v3",input)).normalizerUpgrade,proof.normalizerUpgrade);
    assert.equal((await db.creatorRealtimeSession.findUniqueOrThrow({where:{id}})).lossRevision,0);
  });

  await t.test("AC-02 concurrent first delivery on both versions, old replay, mismatch, one durable row", async () => {
    const path = "/api/telemetry/events/ingest/current-authorized";
    const event = { localId:randomUUID(), telemetryVersion:"team_v13_provenance", source:"electron_team_v13",
      eventKind:"FAN_MESSAGE_RECEIVED", actionSource:"SYSTEM", lifecycle:"OBSERVED", creatorId,
      accountId:creatorId, dialogId:"123", fanId:"123", messageId:"abc", occurredAt:now.toISOString() };
    const input = { events:[event] };
    assert.equal((await post(path+"/status",input)).items[0].status,"ABSENT");
    await post(path+"/status",{events:[event,event]},400);
    await post(path+"/v2",{...input,deviceId:randomUUID()},403);
    assert.equal(await db.teamActivityEvent.count({where:{agencyId}}),0);
    const pair = await Promise.all([post(path,input), post(path+"/v2",input)]);
    assert.equal(pair[0].inserted + pair[1].inserted,1);
    assert.equal(pair[0].duplicated + pair[1].duplicated,1);
    assert.equal((await post(path+"/status",input)).items[0].status,"ACKED");
    assert.deepEqual((await post(path,input)).acknowledgedLocalIds,[event.localId]);
    assert.equal((await post(path+"/status",{events:[{...event,messageId:"def"}]})).items[0].status,"REJECTED");
    assert.equal(await db.teamActivityEvent.count({where:{agencyId}}),1);
  });

  await t.test("AC-02 Desktop 278 bare ACK after legacy storage, receipt ties keep insertion order", async () => {
    const path = "/api/telemetry/events/ingest/current-authorized";
    const events = Array.from({length:16},(_,index) => ({
      localId:"legacy-"+index,telemetryVersion:"team_v13_provenance",source:"electron_team_v13",
      eventKind:"FAN_MESSAGE_RECEIVED",actionSource:"SYSTEM",lifecycle:"OBSERVED",creatorId,
      accountId:creatorId,dialogId:"456",fanId:"456",messageId:"incoming-"+index,occurredAt:now.toISOString(),
    }));
    const input = { events };
    assert.equal((await post(path,input)).inserted,16);
    const where = {agencyId,deviceId,dialogId:"456"};
    const rows = await db.teamActivityEvent.findMany({where,orderBy:[{ts:"asc"},{id:"asc"}]});
    assert.deepEqual(rows.map(row=>row.localId),events.map(event=>event.localId));
    assert.equal(new Set(rows.map(row=>+row.ts)).size,1);
    const first = rows[0];
    const { deliveryDigest, ...legacyExtra } = first.extra;
    assert.ok(deliveryDigest);
    await db.teamActivityEvent.update({where:{id:first.id},data:{extra:legacyExtra}});
    const ack = await post(path,input);
    assert.deepEqual(ack.acknowledgedLocalIds,events.map(event=>event.localId));
    assert.equal(ack.inserted,0);
    assert.equal(ack.duplicated,16);
    const proof = await post(path+"/status",input);
    assert.deepEqual(proof.items,events.map(({localId})=>({localId,status:"ACKED"})));
    const after = await db.teamActivityEvent.findUniqueOrThrow({where:{id:first.id}});
    assert.deepEqual(after.extra,legacyExtra);
    assert.equal(await db.teamActivityEvent.count({where}),16);
  });
});
