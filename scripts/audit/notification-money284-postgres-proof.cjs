'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openNotificationChainFixture, loadNotificationProducer } = require('../test-support/notification-chain212-fixture.cjs');

(async () => {
  const h = await openNotificationChainFixture();
  try {
    const s = await h.scope('nt284');
    const id = randomUUID(), job = { id: 'live_' + id, sourceJobId: null, agencyId: s.agencyId, creatorId: s.creatorId,
      params: { from: '2016-01-01T00:00:00Z', to: new Date(Date.now() + 60000).toISOString(), notificationMode: 'catchup',
        types: ['subscriptions','purchases','tips','likes','comments'] } };
    let page = 0;
    const live = async (source, input = null) => {
      const { notificationObservation: notice, notificationFact: fact } = input || h.live(s, source).canonical;
      page++;
      const chunk = { schemaVersion: 6, normalizerVersion: 'notification-source-v3', collectorVersion: 'notifications-history-v9-source-ledger',
        scanRunId: id, page, observations: [notice], processedRows: 1,
        batches: fact ? [{ notificationType: notice.category, batchKey: 'run:' + id + ':page:' + notice.category + ':' + page, events: [fact] }] : [] };
      return h.write(db => h.sourceLedger.ingestNotificationSourcePage({ db, job, deviceId: s.deviceId, live: true, chunk }));
    };
    const where = { creatorId: s.creatorId };
    const createdAt = new Date(Date.now() - 600000).toISOString(), user = { id: '110023' };
    const missing = { id: 'purchase-284', type: 'purchase', postId: '12345', createdAt, user, text: 'Purchased for $1,234' };
    const known = { ...missing, amount: 1.005 };
    const free = { id: 'free-284', type: 'subscribed', createdAt, user, replacePairs: { '{PRICE}': 'free' } };
    const bad = { id: 'invalid-284', type: 'subscribed', createdAt, user, amountCents: '0.0', amount: 5 };
    assert.equal((await live(missing)).status, 'PARTIAL');
    const before = await h.db.creatorNotificationEvent.findFirst({ where });
    assert.equal(before.reasonCode, 'AMBIGUOUS_AMOUNT');
    assert.equal(before.amountCents, null);
    assert.equal(await h.db.creatorSale.count({ where }), 0);
    const later = await h.full(s, { subscriptions: [free, bad], purchases: [known], all_reconciliation: [known, free, bad] });
    assert.notEqual(later.state.status, 'COMPLETE');
    assert.equal(later.state.fullBackfillVerifiedAt, null);
    assert.equal(later.job.status, 'DONE');
    const event = later.events.find(e => e.notificationId === missing.id);
    assert.equal(event.id, before.id);
    assert.equal(event.disposition, 'FACT');
    assert.equal(event.amountCents, 101);
    assert.equal(later.events.find(e => e.notificationId === bad.id).reasonCode, 'INVALID_AMOUNT');
    assert.deepEqual((await h.db.creatorSubscriptionEvent.findMany({ where })).map(e => [e.externalNotificationId, e.observedPriceCents]), [[free.id, 0]]);
    const getSales = () => h.db.creatorSale.findMany({ where, select: { id: true, amountCents: true } });
    const sales = await getSales();
    assert.deepEqual(sales.map(e => e.amountCents), [101]);
    await live(known);
    await live(missing);
    assert.deepEqual(await getSales(), sales);
    assert.equal((await h.db.creatorNotificationEvent.findUnique({ where: { id: event.id } })).amountCents, 101);
    if (process.env.ONLINOD_LEGACY_DESKTOP_ROOT) {
      const legacy = await loadNotificationProducer(process.env.ONLINOD_LEGACY_DESKTOP_ROOT);
      try {
        const envelope = legacy.normalizeRuntimeWsFrame({direction:'in',data:JSON.stringify({new_message:missing})},{accountId:s.creatorId})[0];
        const old = legacy.canonicalRuntimeEvent({creatorId:s.creatorId,event:envelope});
        assert.equal(old.notificationObservation.amountCents,123400);
        assert.equal((await live(missing,old)).status,'PARTIAL');
        console.log('NT-01: separate Desktop 278 producer executed');
      } finally { legacy.close(); }
    } else {
      const input = h.live(s, { ...missing, amount:1234 }).canonical;
      delete input.notificationObservation.sourceEvidence.amount;
      assert.equal((await live(missing,input)).status, 'PARTIAL');
    }
    assert.deepEqual(await getSales(), sales);
    assert.equal((await h.db.creatorNotificationEvent.findUnique({ where: { id: event.id } })).amountCents, 101);
    console.log('NT-01: legacy display interpretation retained as conflict after current numeric evidence');
    console.log('NT-01/02: live unknown, history corrected, replay and late ambiguous preserved one sale, isolated invalid cents, retained free, partial coverage');
  } finally { await h.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
