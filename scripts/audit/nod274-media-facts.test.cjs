"use strict";
// Use a dedicated local onlinod_test_* Postgres database with the current Core schema.
// Tests use random model IDs and real Prisma transactions, including the financial worker.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const url = new URL(process.env.ONLINOD_NATIVE_TEST_DATABASE_URL);
assert.ok(
  ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(url.pathname)
);
const db = new (require("@prisma/client").PrismaClient)({ datasources: { db: { url: String(url) } } });
require.cache[require.resolve("../../src/prisma")] = { exports: db };
const { scope } = require("./analytics-traffic/fixture.cjs");
const { runRootCommit } = require("../../src/services/db-commit-kernel");
const { hashCanonicalJson } = require("../../src/services/realtime-receipt-hash");
const { lockCreatorFacts } = require("../../src/services/creator-fact-write-authority");
const { publishCanonicalSales } = require("../../src/services/creator-entity-change-service");
const { replaceUsageSources } = require("../../src/services/media-library-service");
const projection = require("../../src/services/media-financial-projection-service");
after(() => db.$disconnect());
const when = "2026-11-20T14:00:00.000Z";
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const epoch = randomUUID();
function fact({
  id = "11",
  price = 1000,
  open = true,
  canonical = false,
  rev = 1,
  legacy = false,
  conflict = false,
  media = "301",
} = {}) {
  const sold = canonical || (open === true && price > 0);
  return {
    messageId: id,
    mediaId: media,
    sentCount: 1,
    soldCount: +sold,
    freeCount: +(!sold && price === 0),
    notOpenedCount: +(!sold && price > 0 && open === false),
    allocationCount: 1,
    allocationIndex: 0,
    purchaseEvidence: canonical ? "CANONICAL" : sold ? "PROVIDER" : "NONE",
    uniqueBuyers: +sold,
    lastSoldAt: sold ? when : null,
    revenueCents: price === null ? null : sold ? price : 0,
    ...(!legacy
      ? {
          priceCents: price,
          providerOpened: open,
          observationEpoch: epoch,
          observationRevision: String(rev),
          ...(conflict ? { purchaseConflict: true } : {}),
        }
      : {}),
  };
}
async function fixture() {
  const creatorId = randomUUID(),
    own = { creatorId, agencyId: "a" + creatorId };
  await scope(db, { ...own, userId: "u" + creatorId });
  await db.creatorMediaAsset.createMany({
    data: ["301", "302"].map((mediaId) => ({ ...own, id: creatorId + mediaId, mediaId, catalogActive: true })),
  });
  const sourceKey = projection.sourceKey(creatorId, "42");
  const source = (
    n,
    facts,
    {
      legacy = false,
      complete = true,
      boundary = "end",
      done = true,
      pageNumber = 1,
      previousHash = null,
      totalFacts = facts.length,
      generation = "1",
      unknownCount = 0,
    } = {}
  ) => {
    const revision = "run" + n;
    const messageMediaEvidence = facts.map((f) => ({
      version: 1,
      complete: true,
      dialogId: "42",
      messageId: f.messageId,
      creatorMediaIds: [f.mediaId],
      excludedMediaIds: [],
    }));
    return {
      protocolVersion: 2,
      sourceKey,
      sourceRevision: revision,
      capturedAt: when,
      messageMediaEvidence,
      coverage: {
        version: 1,
        localRevision: revision,
        messageCount: 2,
        oldestMessageAt: when,
        newestMessageAt: when,
        complete,
        ...(!legacy
          ? {
              evidenceVersion: 2,
              epoch,
              revision: String(n),
              generation,
              boundary: complete ? boundary : null,
              fromAt: when,
              completedAt: complete ? when : null,
              unknownCount,
            }
          : {}),
      },
      facts,
      factPage: {
        runId: hash([sourceKey, revision, legacy ? "media-message-evidence-v1" : "media-message-evidence-v2"]),
        pageNumber,
        previousHash,
        done,
        ...(done ? { totalFacts } : {}),
        pageHash: hashCanonicalJson(facts),
        mediaEvidenceHash: hashCanonicalJson(messageMediaEvidence),
      },
    };
  };
  async function publish(messageId = "11", withdraw = false) {
    const id = creatorId + messageId;
    await runRootCommit(db, async ({ tx }) => {
      await lockCreatorFacts(tx, own.agencyId, creatorId);
      if (withdraw)
        await tx.creatorSale.update({ where: { id }, data: { transactionStatus: "superseded", netCents: null } });
      else
        await tx.creatorSale.create({
          data: {
            ...own,
            id,
            eventFingerprint: hash(id),
            externalTransactionId: "tx" + id,
            fanOnlyFansUserIdAtEvent: "42",
            saleType: "MESSAGE",
            messageId,
            amountCents: 1000,
            netCents: 803,
            transactionStatus: "done",
            currency: "USD",
            purchasedAt: new Date(when),
          },
        });
      await publishCanonicalSales({ db: tx, ...own, saleIds: [id] });
    });
  }
  const state = () =>
    db.creatorMediaUsageSourceState.findUnique({ where: { creatorId_sourceKey: { creatorId, sourceKey } } });
  const asset = (mediaId = "301") =>
    db.creatorMediaAsset.findUnique({ where: { creatorId_mediaId: { creatorId, mediaId } } });
  const send = (packet) => replaceUsageSources({ ...own, db, sources: [packet] });
  return { own, sourceKey, source, state, send, asset, publish };
}
async function drain() {
  for (let i = 0; i < 80; i++) {
    const outcome = await projection.runSweep({ db, limit: 8, maxRuntimeMs: 10000 });
    assert.ok(outcome.ok);
    if (!(await db.domainWorkItem.count({ where: { workClass: projection.WORK_CLASS, isOutstanding: true } }))) return;
  }
  assert.fail("projection did not converge");
}
test("MU-01 DM-05 missing price and missing open remain unknown; explicit free stays free", async () => {
  const f = await fixture();
  await f.send(f.source(1, [fact({ price: null }), fact({ id: "12", open: null, media: "302" })], { unknownCount: 2 }));
  for (const id of ["301", "302"]) {
    const row = await f.asset(id);
    assert.deepEqual(
      [row.sentCount, row.soldCount, row.freeCount, row.notOpenedCount, row.revenueUnknownCount],
      [1, 0, 0, 0, 1]
    );
  }
  assert.equal((await f.state()).coverage.unknownMessageCount, 2);
  await f.send(f.source(2, [fact({ price: 0, rev: 2 }), fact({ id: "12", media: "302", open: false, rev: 2 })]));
  assert.equal((await f.asset()).freeCount, 1);
  assert.equal((await f.asset("302")).notOpenedCount, 1);
  assert.equal((await f.state()).coverage.unknownMessageCount, 0);
});
test("MU-02 old FREE corrected independently from 803-cent sale; no duplicate", async () => {
  const f = await fixture();
  await f.send(f.source(1, [fact({ legacy: true, price: 0, open: false })], { legacy: true }));
  await f.publish("12");
  const second = f.source(2, [fact({ open: false, rev: 2 }), fact({ id: "12", media: "302", rev: 2 })]);
  await f.send(second);
  assert.equal((await f.send(second)).staleSources, 1);
  await drain();
  assert.equal((await f.asset()).notOpenedCount, 1);
  assert.equal((await f.asset("302")).revenueCents, 803);
  const conflict = f.source(3, [fact({ rev: 3, conflict: true }), fact({ id: "12", media: "302", rev: 3 })], {
    unknownCount: 1,
  });
  await f.send(conflict);
  assert.equal((await f.asset("302")).revenueCents, 803);
  assert.equal((await f.asset()).revenueUnknownCount, 1);
});
test("MU-03 legacy v2 provider evidence survives canonical withdrawal, both orders", async () => {
  for (const order of [
    [1, 2],
    [2, 1],
  ]) {
    const f = await fixture();
    await f.publish();
    for (const n of order) await f.send(f.source(n, [fact({ legacy: true, canonical: n === 1 })], { legacy: true }));
    await drain();
    assert.equal((await f.asset()).revenueCents, 803);
    await f.publish("11", true);
    await drain();
    const row = await f.asset();
    assert.deepEqual([row.soldCount, row.notOpenedCount, row.revenueCents, row.revenueUnknownCount], [1, 0, 0, 1]);
  }
});
test("MU-04 explicit provider false supersedes older true only, canonical independent", async () => {
  const f = await fixture();
  await f.send(f.source(1, [fact()]));
  await f.send(f.source(3, [fact({ open: false, rev: 3 })]));
  await f.send(f.source(2, [fact({ rev: 2 })]));
  assert.equal((await f.asset()).soldCount, 0);
  assert.equal((await f.asset()).notOpenedCount, 1);
  await f.publish();
  await drain();
  assert.equal((await f.asset()).revenueCents, 803);
  await f.send(f.source(4, [fact({ open: false, rev: 4, canonical: true })]));
  assert.equal((await f.asset()).soldCount, 1);
  await f.publish("11", true);
  await drain();
  assert.equal((await f.asset()).notOpenedCount, 1);
  await f.send(f.source(5, [fact({ legacy: true })], { legacy: true }));
  assert.equal((await f.asset()).soldCount, 0);
});
test("MU-05 no full timestamp on partial, stale, window-only legacy, or phantom completion", async () => {
  const f = await fixture();
  await db.creatorMediaUsageSourceState.create({ data: { ...f.own, sourceKey: f.sourceKey, sourceRevision: "0" } });
  await f.send(f.source(1, [fact()], { boundary: "window" }));
  assert.equal((await f.state()).factProtocol, 0);
  assert.ok(!(await f.state()).coverage.completedAt);
  const first = f.source(3, [fact({ rev: 3 })], { done: false });
  await f.send(first);
  assert.ok(!(await f.state()).coverage.completedAt);
  const last = f.source(3, [fact({ id: "12", media: "302", rev: 3 })], {
    pageNumber: 2,
    previousHash: first.factPage.pageHash,
    totalFacts: 2,
  });
  await assert.rejects(f.send({ ...last, factPage: { ...last.factPage, totalFacts: 3 } }), {
    code: "MEDIA_USAGE_FACT_RUN_CONFLICT",
  });
  await f.send(last);
  const state = await f.state();
  assert.equal(state.factProtocol, 2);
  assert.ok(Date.parse(state.coverage.completedAt) > 0);
  assert.equal(state.coverage.latest.complete, true);
  await f.send(last);
  await f.send(f.source(2, [fact({ rev: 2 })]));
  assert.equal((await f.state()).coverage.completedAt, state.coverage.completedAt);
  await f.send(f.source(4, [fact({ rev: 4 })], { complete: false }));
  const newer = await f.state();
  assert.equal(newer.coverage.latest.complete, false);
  assert.equal(newer.coverage.completedAt, state.coverage.completedAt);
});
test("MU-03 MU-04 provider versions remain independent from missing fields and price", async () => {
  for (const order of [
    [1, 3, 2],
    [1, 2, 3],
    [3, 2, 1],
  ]) {
    const f = await fixture();
    const pages = {
      1: fact({ rev: 1 }),
      2: fact({ open: false, rev: 2, price: null }),
      3: fact({ rev: 3, price: 803, open: null }),
    };
    for (const n of order) await f.send(f.source(n, [pages[n]]));
    const stored = await db.creatorMediaUsageFact.findFirst({ where: f.own });
    assert.equal(stored.observedPayload.priceCents, 803);
    assert.equal(stored.observedPayload.providerOpened, false);
    assert.equal((await f.asset()).notOpenedCount, 1);
  }
});
test("MU-05 two attachments split across pages count one unknown, current and 268 run IDs", async () => {
  const f = await fixture();
  const part = (n, overrides = {}) => {
    const first = n === 1;
    const row = { ...fact({ price: null, media: first ? "301" : "302" }), allocationCount: 2, allocationIndex: n - 1 };
    const page = f.source(1, [row], { done: !first, pageNumber: n, unknownCount: 1, totalFacts: 2, ...overrides });
    page.messageMediaEvidence[0].creatorMediaIds = ["301", "302"];
    page.factPage.mediaEvidenceHash = hashCanonicalJson(page.messageMediaEvidence);
    return page;
  };
  const one = part(1),
    two = part(2, { previousHash: one.factPage.pageHash });
  await f.send(one);
  assert.ok(!(await f.state()).coverage.completedAt);
  await assert.rejects(f.send({ ...two, factPage: { ...two.factPage, pageHash: "0".repeat(64) } }), {
    code: "MEDIA_USAGE_FACT_INVALID",
  });
  await f.send(two);
  const prior = (await f.state()).coverage;
  assert.equal(prior.latest.complete, true);
  assert.equal(prior.unknownMessageCount, 1);
  for (const p of [one, two]) {
    p.factPage.runId = hash([f.sourceKey, p.sourceRevision, "media-message-evidence-v1"]);
    await f.send(p);
    const replay = (await f.state()).coverage;
    assert.equal(replay.latest.complete, true);
    assert.equal(replay.completedAt, prior.completedAt);
    assert.equal(replay.unknownMessageCount, 1);
  }
});
test("MU-05 truncated ordinal stream cannot complete even with a matching totalFacts", async () => {
  const f = await fixture();
  const half = f.source(1, [{ ...fact(), allocationCount: 2 }]);
  half.messageMediaEvidence[0].creatorMediaIds = ["301", "302"];
  half.factPage.mediaEvidenceHash = hashCanonicalJson(half.messageMediaEvidence);
  await assert.rejects(f.send(half), { code: "MEDIA_USAGE_ALLOCATION_CONFLICT" });
  assert.equal(await f.state(), null);
});
test("MU-01 unknown offer retained separately from verified canonical NET and explicit free", async () => {
  const f = await fixture();
  await f.publish();
  const offer = fact({ price: null, canonical: true, open: null });
  const free = { ...fact({ id: "12", media: "302", price: 0, open: null }), revenueCents: null };
  await f.send(f.source(1, [offer, free], { unknownCount: 2 }));
  await drain();
  const stored = await db.creatorMediaUsageFact.findFirst({ where: { ...f.own, mediaId: "301" } });
  assert.equal(stored.observedPayload.priceCents, null);
  assert.equal(stored.observedPayload.revenueCents, null);
  assert.equal((await f.asset()).revenueCents, 803);
  assert.equal((await f.asset("302")).freeCount, 1);
  assert.equal((await f.state()).coverage.unknownMessageCount, 2);
});
test("MU-05 terminal page must account for announced attachments and respect snapshot revision", async () => {
  const f = await fixture();
  const missing = f.source(1, [fact()]);
  missing.facts = [];
  missing.factPage.totalFacts = 0;
  missing.factPage.pageHash = hashCanonicalJson([]);
  await assert.rejects(f.send(missing), { code: "MEDIA_USAGE_ALLOCATION_CONFLICT" });
  await assert.rejects(f.send(f.source(1, [fact({ rev: 2 })])), { code: "MEDIA_USAGE_FACT_INVALID" });
  assert.equal(await f.state(), null);
});
test("MU-05 obsolete epoch cannot reassert itself after archive replacement", async () => {
  const f = await fixture();
  await db.creatorMediaUsageSourceState.create({
    data: {
      ...f.own,
      sourceKey: f.sourceKey,
      sourceRevision: "0",
      factProtocol: 2,
      coverage: { version: 2, expected: { epoch, revision: "1", generation: "1" } },
    },
  });
  await f.send(f.source(1, [fact()]));
  const epoch2 = randomUUID();
  const current = f.source(2, [{ ...fact({ open: false, rev: 2 }), observationEpoch: epoch2 }], { generation: "2" });
  current.coverage.epoch = epoch2;
  current.capturedAt = "2026-11-22T14:00:00.000Z";
  await f.send(current);
  await f.send(f.source(3, [fact({ rev: 3 })]));
  assert.equal((await f.state()).coverage.latest.epoch, epoch2);
  assert.equal((await f.asset()).soldCount, 0);
});
test("MU-05 only a verified newer full generation can supersede a local epoch", async () => {
  const f = await fixture(),
    before = "sqlite:" + randomUUID(),
    after = "sqlite:" + randomUUID();
  function page(rev, localEpoch, generation, open, date) {
    const p = f.source(rev, [{ ...fact({ rev, open }), observationEpoch: localEpoch }], {
      generation: String(generation),
    });
    p.coverage.epoch = localEpoch;
    p.capturedAt = date;
    return p;
  }
  await f.send(page(1, before, 1, true, "2026-12-22T14:00:00.000Z"));
  await f.send(page(2, after, 1, false, "2099-11-22T14:00:00.000Z"));
  assert.equal((await f.state()).coverage.latest.epoch, before);
  assert.equal((await f.asset()).soldCount, 1);
  const state = await f.state();
  const expected = { epoch: after, revision: "3", generation: "2", forceFull: true };
  await db.creatorMediaUsageSourceState.update({
    where: { id: state.id },
    data: { coverage: { ...state.coverage, expected } },
  });
  await f.send(page(3, after, 2, false, "2026-10-22T14:00:00.000Z"));
  assert.equal((await f.state()).coverage.latest.epoch, after);
  assert.equal((await f.asset()).soldCount, 0);
  await f.send(page(4, before, 1, true, "2099-11-22T14:00:00.000Z"));
  assert.equal((await f.state()).coverage.latest.epoch, after);
  assert.equal((await f.asset()).soldCount, 0);
});
test("MU-05 a local handover can precede completion of a server-planned full job", async () => {
  const f = await fixture(),
    before = "sqlite:" + randomUUID(),
    after = "sqlite:" + randomUUID();
  function page(rev, epoch, open) {
    const p = f.source(rev, [{ ...fact({ rev, open }), observationEpoch: epoch }], { generation: String(rev) });
    p.coverage.epoch = epoch;
    return p;
  }
  await f.send(page(1, before, true));
  await f.send(page(2, after, false));
  assert.equal((await f.state()).coverage.latest.epoch, before);
  await db.dialogScanRun.create({
    data: {
      ...f.own,
      dialogId: "__dialog_discovery__",
      mode: "discovery",
      status: "COMPLETED",
      generation: 3,
      pagesProcessed: 1,
      progress: { hasMore: false, dialogsFound: 1 },
      continuation: { forceChildFull: true },
      completedAt: new Date(when),
    },
  });
  await f.send(page(3, after, false));
  assert.equal((await f.state()).coverage.latest.epoch, after);
  assert.equal((await f.asset()).soldCount, 0);
});
