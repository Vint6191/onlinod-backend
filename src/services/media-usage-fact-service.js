"use strict";

const crypto = require("node:crypto");
const { hashCanonicalJson } = require("./realtime-receipt-hash");
const { publishMediaResult } = require("./media-entity-change-service");
const MAX_FACTS = 2000, MAX_LEGACY_MEDIA = 2000, MAX_RUNS = 8;
const financialMedia = require("./media-financial-projection-service");
const mediaEvidence = require("./media-message-evidence-service");
const COUNTS = financialMedia.COUNTS;
const observation = require("./media-usage-observation");

function fail(code, sourceKey, reason, status = 409) {
  throw Object.assign(new Error(code), { code, sourceKey, reason, status });
}
function text(value, max) { return typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value; }
function timestamp(value) { return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null; }
function key(fact) { return JSON.stringify([fact.messageId, fact.mediaId]); }
function compareKey(a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0; }
function zero() { return { sentCount: 0, soldCount: 0, notOpenedCount: 0, freeCount: 0, revenueCents: 0, uniqueBuyers: 0, lastSoldAt: null }; }
function counters(row) {
  return { ...Object.fromEntries(COUNTS.map(field => [field, Number(row?.[field] || 0)])),
    uniqueBuyers: Number(row?.uniqueBuyers || 0), lastSoldAt: row?.lastSoldAt ? new Date(row.lastSoldAt).toISOString() : null };
}

// sourceRevision is an opaque producer revision, never a cross-device clock.
// Every accepted contribution is attached to immutable message/media identity.
function normalizeUsageFactSource(input) {
  const sourceKey = input?.sourceKey;
  if (input?.protocolVersion !== 2) fail("MEDIA_USAGE_FACT_PROTOCOL_REQUIRED", sourceKey, "aggregate snapshots cannot prove complete or newer facts");
  const capturedAt = timestamp(input.capturedAt);
  if (!text(sourceKey, 240) || !text(input.sourceRevision, 100) || (input.capturedAt != null && !capturedAt)) fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "source identity");
  const coverage = input.coverage, page = input.factPage;
  if (!coverage || coverage.version !== 1 || typeof coverage.complete !== "boolean" || !text(coverage.localRevision, 200)
    || !Number.isSafeInteger(coverage.messageCount) || coverage.messageCount < 0
    || !(coverage.oldestMessageAt === null || timestamp(coverage.oldestMessageAt))
    || !(coverage.newestMessageAt === null || timestamp(coverage.newestMessageAt))
    || (coverage.messageCount === 0 && (coverage.oldestMessageAt !== null || coverage.newestMessageAt !== null))
    || (coverage.messageCount > 0 && (!coverage.oldestMessageAt || !coverage.newestMessageAt || Date.parse(coverage.oldestMessageAt) > Date.parse(coverage.newestMessageAt)))) {
    fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "coverage");
  }
  if (!Array.isArray(input.facts) || input.facts.length > MAX_FACTS || Buffer.byteLength(JSON.stringify(input)) > 4 * 1024 * 1024) {
    fail("MEDIA_LIBRARY_USAGE_SOURCE_TOO_LARGE", sourceKey, "bounded fact page required", 413);
  }
  const messageMediaEvidence = mediaEvidence.normalizeMessageMediaEvidence(input.messageMediaEvidence, sourceKey);
  const extended = coverage.evidenceVersion === 2;
  if (coverage.evidenceVersion !== undefined && !extended) fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "unsupported evidence");
  if (extended && (!text(coverage.epoch, 200) || !observation.revision(coverage.revision)
    || !(coverage.generation === null || observation.revision(coverage.generation))
    || ![null,"end","window"].includes(coverage.boundary)
    || !(coverage.fromAt === null || timestamp(coverage.fromAt))
    || !(coverage.completedAt === null || timestamp(coverage.completedAt))
    || !Number.isSafeInteger(coverage.unknownCount) || coverage.unknownCount < 0 || coverage.unknownCount > coverage.messageCount
    || (coverage.complete && (!coverage.boundary || !coverage.completedAt || (coverage.boundary === "window" && !coverage.fromAt)))
    || input.messageMediaEvidence === undefined || input.sourceRevision !== coverage.localRevision)) {
    fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "archive observation coverage");
  }
  // Unknown capture times do not invalidate positive immutable facts. They
  // cannot authorize an empty replacement, a baseline switch or completion.
  const hasCapture = Date.parse(capturedAt) > 0 &&
    (!extended || !coverage.complete || Date.parse(coverage.completedAt) > 0);
  if (!hasCapture && !input.facts.length && !messageMediaEvidence.length && !(page?.pageNumber > 1 && page.done)) {
    fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "MEDIA_USAGE_OBSERVATION_MISSING");
  }
  const runHash = domain => crypto.createHash("sha256").update(JSON.stringify(
    domain ? [sourceKey, coverage.localRevision, domain] : [sourceKey, coverage.localRevision])).digest("hex");
  // Desktop 268 passes through the complete extended page, but uses the v1
  // run namespace. PG changes the revision domain on upgrade. Neither variant
  // may change a page hash, coverage or manifest in an existing run.
  const runId = runHash(input.messageMediaEvidence === undefined ? null : "media-message-evidence-v1");
  if (!page || (page.runId !== runId && (!extended || page.runId !== runHash("media-message-evidence-v2"))) || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1
    || typeof page.done !== "boolean" || !/^[a-f0-9]{64}$/.test(page.pageHash || "")
    || !(page.previousHash === null || /^[a-f0-9]{64}$/.test(page.previousHash || ""))
    || page.pageHash !== hashCanonicalJson(input.facts)
    || (page.done && (!Number.isSafeInteger(page.totalFacts) || page.totalFacts < 0))
    || (input.messageMediaEvidence !== undefined
      ? page.mediaEvidenceHash !== hashCanonicalJson(input.messageMediaEvidence)
      : page.mediaEvidenceHash !== undefined)
    || (!page.done && (page.totalFacts !== undefined || (input.facts.length === 0 && messageMediaEvidence.length === 0)))) {
    fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "page manifest");
  }
  let prior = null, priorAllocation = null;
  const facts = input.facts.map(fact => {
    if (!fact || !text(fact.messageId, 240) || !text(fact.mediaId, 240) || fact.sentCount !== 1
      || ![0, 1].includes(fact.soldCount) || ![0, 1].includes(fact.notOpenedCount) || ![0, 1].includes(fact.freeCount)
      || (extended ? !observation.validObservation(fact, coverage)
        : fact.soldCount + fact.notOpenedCount + fact.freeCount !== 1
          || !Number.isSafeInteger(fact.revenueCents) || fact.revenueCents < 0 || fact.revenueCents > 2_000_000_000
          || (!fact.soldCount && fact.revenueCents !== 0))
      || fact.uniqueBuyers !== fact.soldCount
      || (fact.sentAt !== undefined && (!extended || timestamp(fact.sentAt) !== fact.sentAt || !(Date.parse(fact.sentAt) > 0)))
      || (fact.lastSoldAt !== null && (!fact.soldCount || !timestamp(fact.lastSoldAt)))) fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "fact contribution");
    const next = [fact.messageId, fact.mediaId];
    if (prior && compareKey(prior, next) >= 0) fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "fact keyset order");
    prior = next;
    if ((fact.allocationCount !== undefined || fact.allocationIndex !== undefined)
      && (!Number.isSafeInteger(fact.allocationCount) || fact.allocationCount < 1 || fact.allocationCount > 100000
        || !Number.isSafeInteger(fact.allocationIndex) || fact.allocationIndex < 0 || fact.allocationIndex >= fact.allocationCount)) fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "allocation ordinal");
    if (fact.allocationCount !== undefined) {
      if (priorAllocation?.messageId === fact.messageId
        && (priorAllocation.count !== fact.allocationCount || priorAllocation.index >= fact.allocationIndex)) {
        fail("MEDIA_USAGE_ALLOCATION_CONFLICT", sourceKey, "message attachment ordinals overlap or disagree");
      }
      priorAllocation = { messageId: fact.messageId, count: fact.allocationCount, index: fact.allocationIndex };
    }
    if (fact.purchaseEvidence !== undefined && !["PROVIDER","CANONICAL","NONE"].includes(fact.purchaseEvidence)) fail("MEDIA_USAGE_FACT_INVALID", sourceKey, "purchase evidence");
    return { messageId: fact.messageId, mediaId: fact.mediaId, ...counters(fact), lastSoldAt: null,
      ...(fact.sentAt ? { sentAt: fact.sentAt } : {}),
      ...(extended ? { priceCents: fact.priceCents, providerOpened: fact.providerOpened,
        observationEpoch: fact.observationEpoch, observationRevision: fact.observationRevision,
        purchaseConflict: fact.purchaseConflict === true,
        revenueCents: fact.providerOpened === null && fact.purchaseEvidence !== "CANONICAL" ? null : fact.revenueCents } : {}),
      ...(fact.allocationCount === undefined ? {} : { allocationCount: fact.allocationCount, allocationIndex: fact.allocationIndex }),
      ...(fact.purchaseEvidence === undefined ? {} : { purchaseEvidence: fact.purchaseEvidence }) };
  });
  return { protocolVersion: 2, sourceKey, sourceRevision: input.sourceRevision, capturedAt: hasCapture ? new Date(capturedAt) : null,
    coverage: { version: 1, complete: coverage.complete, localRevision: coverage.localRevision, messageCount: coverage.messageCount,
      ...(extended ? { evidenceVersion: 2, epoch: coverage.epoch, revision: coverage.revision,
        generation: coverage.generation, unknownCount: coverage.unknownCount, boundary: coverage.boundary,
        fromAt: timestamp(coverage.fromAt), completedAt: timestamp(coverage.completedAt) } : {}),
      oldestMessageAt: coverage.oldestMessageAt && timestamp(coverage.oldestMessageAt), newestMessageAt: coverage.newestMessageAt && timestamp(coverage.newestMessageAt) },
    facts, messageMediaEvidence, preEvidence: input.messageMediaEvidence === undefined, factPage: { ...page } };
}

// Both producers repeat a message's evidence on the page following a split,
// including when the page filled just before its first attachment. The cursor
// stores a single digest, not a list of missing media or a scan of old facts.
function checkPageEvidence(source, prior) {
  if (source.coverage.evidenceVersion !== 2) return null;
  const last = source.facts.at(-1);
  const pageEnd = last ? [last.messageId, last.mediaId] : prior?.lastKey;
  const present = new Set(source.facts.map(key));
  let deferred = null, resumed = !prior?.deferred;
  for (const row of source.messageMediaEvidence) {
    if (!resumed && prior.deferred === hashCanonicalJson(row)) resumed = true;
    for (const mediaId of row.creatorMediaIds) {
      const id = [row.messageId, mediaId];
      if ((prior?.lastKey && compareKey(id, prior.lastKey) <= 0) || present.has(JSON.stringify(id))) continue;
      if (source.factPage.done || (pageEnd && compareKey(id, pageEnd) <= 0) || (deferred && deferred !== row))
        fail("MEDIA_USAGE_ALLOCATION_CONFLICT", source.sourceKey, "announced attachment missing in page");
      deferred = row;
    }
  }
  if (!resumed) fail("MEDIA_USAGE_ALLOCATION_CONFLICT", source.sourceKey, "attachment manifest continuation missing");
  return deferred ? hashCanonicalJson(deferred) : null;
}

function advanceRun(state, source, now) {
  const { factPage: page, coverage, sourceKey } = source;
  const runs = (state?.coverage?.version === 2 && Array.isArray(state.coverage.runs) ? state.coverage.runs : [])
    .filter(run => Number(run.expiresAt) > now).slice(-MAX_RUNS);
  const prior = runs.find(run => run.runId === page.runId);
  const coverageHash = hashCanonicalJson(coverage);
  if (prior) {
    if (prior.coverageHash !== coverageHash || prior.sourceRevision !== source.sourceRevision || prior.capturedAt !== (source.capturedAt?.toISOString() ?? null)) {
      fail("MEDIA_USAGE_FACT_RUN_CONFLICT", sourceKey, "run content changed");
    }
    if (page.pageNumber <= prior.pageNumber) {
      if (page.pageNumber === prior.pageNumber && hashCanonicalJson(page) !== prior.manifestHash) fail("MEDIA_USAGE_FACT_RUN_CONFLICT", sourceKey, "page content changed");
      return { duplicate: true };
    }
    if (prior.done || page.pageNumber !== prior.pageNumber + 1 || page.previousHash !== prior.pageHash) fail("MEDIA_USAGE_FACT_PAGE_GAP", sourceKey, "page hash chain");
  } else if (page.pageNumber !== 1 || page.previousHash !== null) fail("MEDIA_USAGE_FACT_RUN_RESTART_REQUIRED", sourceKey, "bounded run receipt expired; restart from page one");
  if (prior?.lastKey && source.facts.length && compareKey(prior.lastKey, [source.facts[0].messageId, source.facts[0].mediaId]) >= 0) {
    fail("MEDIA_USAGE_FACT_RUN_CONFLICT", sourceKey, "page keyset overlaps");
  }
  const receivedFacts = (prior?.receivedFacts || 0) + source.facts.length;
  let previousMessage = prior?.lastKey?.[0], receivedMessages = prior?.receivedMessages || 0;
  // The manifest total is not sufficient when a page bisects the media set
  // of one message. Keep a bounded cursor for just that unfinished allocation.
  let pending = prior?.pending || null;
  for (const fact of source.facts) {
    const sameMessage = fact.messageId === previousMessage;
    if (!sameMessage) { receivedMessages += 1; previousMessage = fact.messageId; }
    if (coverage.evidenceVersion !== 2) continue;
    if (!pending) {
      if (sameMessage || fact.allocationIndex !== 0 || fact.allocationCount == null)
        fail("MEDIA_USAGE_ALLOCATION_CONFLICT", sourceKey, "allocation must start at zero");
    } else if (fact.messageId !== pending.messageId || fact.allocationIndex !== pending.index
      || fact.allocationCount !== pending.count || fact.observationRevision !== pending.revision) {
      fail("MEDIA_USAGE_ALLOCATION_CONFLICT", sourceKey, "allocation continuation mismatch");
    }
    pending = fact.allocationIndex + 1 === fact.allocationCount ? null : { messageId: fact.messageId,
      count: fact.allocationCount, index: fact.allocationIndex + 1, revision: fact.observationRevision };
  }
  if (page.done && pending) fail("MEDIA_USAGE_ALLOCATION_CONFLICT", sourceKey, "incomplete message allocation");
  if (receivedMessages > coverage.messageCount) fail("MEDIA_USAGE_FACT_RUN_CONFLICT", sourceKey, "facts exceed message coverage");
  if (page.done && page.totalFacts !== receivedFacts) fail("MEDIA_USAGE_FACT_RUN_CONFLICT", sourceKey, "manifest fact count");
  const last = source.facts.at(-1);
  const receipt = { runId: page.runId, pageNumber: page.pageNumber, pageHash: page.pageHash, manifestHash: hashCanonicalJson(page), receivedFacts, receivedMessages,
    lastKey: last ? [last.messageId, last.mediaId] : prior?.lastKey || null, done: page.done,
    pending, deferred: checkPageEvidence(source, prior),
    unknownMessages: prior?.unknownMessages || 0, lastUnknown: prior?.lastUnknown || null,
    unknownReason: prior?.unknownReason || null,
    coverageHash, sourceRevision: source.sourceRevision, capturedAt: source.capturedAt?.toISOString() ?? null, expiresAt: now + 86_400_000 };
  // Independent PCs can make progress. Eviction only makes an old producer
  // restart its bounded traversal; stable facts make that replay idempotent.
  return { duplicate: false, receipt, current: Boolean(source.capturedAt) && observation.currentManifest(state?.coverage, source, state?.forcedGeneration),
    coverage: { ...state?.coverage, version: 2, fullCoverage: state?.coverage?.fullCoverage || null,
    runs: [...runs.filter(run => run.runId !== page.runId), receipt].slice(-MAX_RUNS) } };
}

async function mergeUsageFactSourceTx(tx, { agencyId, creatorId, source }) {
  const scope = { agencyId, creatorId, sourceKey: source.sourceKey };
  // Older readers can emit an empty partial page with collectionFromAt as
  // its date when a thread disappears. Acknowledge without publishing that
  // date, erasing an existing R2 proof or requesting a whole-history retry.
  if (source.coverage.evidenceVersion === 2 && !source.coverage.complete && !source.coverage.messageCount
      && !source.facts.length && !source.messageMediaEvidence?.length && source.factPage.pageNumber === 1) {
    return { accepted: false, stale: true, acceptedItems: 0, missingMediaIds: [] };
  }
  // One read under the existing creator lock, including the clock for
  // expiration and completion. Keep a timestamp even for a brand-new source.
  const [state] = await tx.$queryRawUnsafe(`SELECT clock_timestamp() AS now, s."factProtocol", s.coverage
    FROM (VALUES(1)) base(x) LEFT JOIN "CreatorMediaUsageSourceState" s
      ON s."agencyId"=$1 AND s."creatorId"=$2 AND s."sourceKey"=$3`, agencyId, creatorId, source.sourceKey);
  const now = state.now;
  // Core has required audit timestamps. This clock is for storage only, never
  // used as an observation, a run identity, ordering evidence or completion.
  const storedAt = source.capturedAt ?? now;
  // The first page can beat the history job's acknowledgement. Consult the
  // server plan only on a handover between two different local databases.
  const latestEpoch = state.coverage?.latest?.epoch;
  if (source.coverage.epoch?.startsWith("sqlite:") && latestEpoch?.startsWith("sqlite:")
    && source.coverage.epoch !== latestEpoch && source.coverage.generation
    && state.coverage.expected?.generation !== source.coverage.generation) {
    const [plan] = await tx.$queryRawUnsafe(`SELECT r.generation::text AS generation,
      COALESCE((r.continuation->'forceChildFull')='true'::jsonb,
        (j.params->'forceChildFull')='true'::jsonb,false) AS forced
      FROM "DialogScanRun" r LEFT JOIN "JobInstance" j ON j.id=r."jobId"
      WHERE r."agencyId"=$1 AND r."creatorId"=$2 AND r."dialogId"='__dialog_discovery__'
      ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1`, agencyId, creatorId);
    if (plan?.forced) state.forcedGeneration = plan.generation;
  }
  const run = advanceRun(state, source, now.getTime());
  if (run.duplicate) return { accepted: false, stale: true, acceptedItems: 0, missingMediaIds: [], awaitingCompleteSource: state?.factProtocol === 0,
    awaitingCompleteReason: state?.coverage?.awaitingCompleteReason || "COMPLETE_MANIFEST_REQUIRED" };
  const evidenceChanged = await mediaEvidence.publishMessageMediaEvidence(tx, {
    agencyId, creatorId, sourceKey: source.sourceKey, evidence: source.messageMediaEvidence || [],
  });
  // A source absent from the old atomic state+aggregate writer has no legacy
  // aggregate to replace. The v2 hot path never counts/scans its source history.
  const legacy = state?.factProtocol === 0;
  const extended = source.coverage.evidenceVersion === 2;
  const terminal = run.current && source.coverage.complete && source.factPage.done;
  // A bounded collection window cannot replace a historical legacy baseline.
  let activate = legacy && terminal && (extended ? source.coverage.boundary === "end" : source.preEvidence);
  let legacyRows = [];
  const mediaIds = [...new Set(source.facts.map(fact => fact.mediaId))];
  const contributions = mediaIds.length ? await tx.creatorMediaUsageContribution.findMany({ where: { ...scope, mediaId: { in: mediaIds } }, take: MAX_FACTS }) : [];
  const contributionById = new Map(contributions.map(row => [row.mediaId, row]));
  if (activate) {
    // Only original legacy rows need an atomic switch. The former aggregate API
    // admitted at most 2000 distinct media; new fact media project immediately
    // and never enlarge this set. A partial index serves this bounded lookup.
    const pending = await tx.$queryRawUnsafe(`SELECT * FROM "CreatorMediaUsageContribution"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "sourceKey"=$3
        AND ("factBaseline" IS NULL OR "factBaseline"->>'legacyPending'='true') LIMIT $4`,
    agencyId, creatorId, source.sourceKey, MAX_LEGACY_MEDIA + 1);
    if (pending.length > MAX_LEGACY_MEDIA) fail("MEDIA_USAGE_LEGACY_BASELINE_INVALID", source.sourceKey, "legacy aggregate exceeds the former writer bound");
    for (const row of pending) contributionById.set(row.mediaId, row);
    legacyRows = pending;
  }
  const existing = source.facts.length ? await tx.$queryRawUnsafe(`
    SELECT f."sourceMessageId", f."mediaId", f.payload, f."observedPayload", f.purchased FROM "CreatorMediaUsageFact" f
    JOIN jsonb_to_recordset($4::jsonb) AS page("messageId" text, "mediaId" text)
      ON f."sourceMessageId"=page."messageId" AND f."mediaId"=page."mediaId"
    WHERE f."agencyId"=$1 AND f."creatorId"=$2 AND f."sourceKey"=$3`, agencyId, creatorId, source.sourceKey, JSON.stringify(source.facts)) : [];
  const previous = new Map(existing.map(row => [key({ messageId: row.sourceMessageId, mediaId: row.mediaId }), row]));
  const financialStates = await financialMedia.statesForFacts(tx, scope, source.facts.map(fact => ({ ...fact, sourceKey: source.sourceKey })));
  const messageEvidence = await mediaEvidence.evidenceForFacts(tx, scope, source.facts.map(fact => ({ ...fact, sourceKey: source.sourceKey })));
  // Legacy producers supply per-attachment ordinals without a complete message
  // manifest. They may add missing stable facts, but cannot change an existing
  // denominator or reuse another attachment's ordinal and mint package money.
  const unproven = source.facts.filter(fact => fact.allocationCount !== undefined
    && !messageEvidence.has(JSON.stringify([source.sourceKey, fact.messageId])));
  if (unproven.length) {
    const [conflict] = await tx.$queryRawUnsafe(`SELECT 1 AS conflict FROM "CreatorMediaUsageFact" f
      JOIN jsonb_to_recordset($4::jsonb) x("messageId" text,"mediaId" text,"allocationCount" int,"allocationIndex" int)
        ON f."sourceMessageId"=x."messageId"
      WHERE f."agencyId"=$1 AND f."creatorId"=$2 AND f."sourceKey"=$3
        AND COALESCE(f."observedPayload",f.payload) ? 'allocationCount'
        AND ((COALESCE(f."observedPayload",f.payload)->>'allocationCount')::int<>x."allocationCount"
          OR (f."mediaId"=x."mediaId" AND (COALESCE(f."observedPayload",f.payload)->>'allocationIndex')::int<>x."allocationIndex")
          OR (f."mediaId"<>x."mediaId" AND (COALESCE(f."observedPayload",f.payload)->>'allocationIndex')::int=x."allocationIndex"))
      LIMIT 1`, agencyId, creatorId, source.sourceKey, JSON.stringify(unproven));
    if (conflict) fail("MEDIA_USAGE_ALLOCATION_CONFLICT", source.sourceKey, "complete validated message evidence required for allocation changes");
  }
  const changed = [], baselines = new Map(), pendingLegacy = new Set();
  for (const incoming of source.facts) {
    const old = previous.get(key(incoming)), oldObserved = old?.observedPayload || old?.payload;
    const state = financialStates.get(JSON.stringify([source.sourceKey,incoming.messageId]));
    // Pre-evidence imports cannot revise an existing unproven structure.
    // Desktop 268+ includes the evidence kind. A corrected observation is
    // independent of any other message on the page.
    if (!extended && oldObserved && !observation.extended(oldObserved) && !state
      && incoming.purchaseEvidence === undefined && oldObserved.purchaseEvidence === undefined
      && !oldObserved.soldCount && !incoming.soldCount && oldObserved.freeCount !== incoming.freeCount)
      fail("MEDIA_USAGE_FACT_CONFLICT", source.sourceKey, "unversioned contribution changed without evidence");
    let observed = observation.mergeObservation(oldObserved, incoming, run.current);
    // A late old desktop omits ordinals; it cannot erase already-proven exact
    // attachment allocation metadata for the same immutable message/media fact.
    if (observed.allocationCount === undefined && oldObserved?.allocationCount !== undefined) observed = {
      ...observed, allocationCount: oldObserved.allocationCount, allocationIndex: oldObserved.allocationIndex,
    };
    const fact = financialMedia.effectiveFact(observed, state, messageEvidence.get(JSON.stringify([source.sourceKey, incoming.messageId])));
    // The same message can straddle fact pages. Count each missing observation
    // once, regardless of the number of attachments or financial projections.
    if (extended && run.receipt.lastUnknown !== incoming.messageId && (observed.purchaseConflict
      || observed.priceCents === null || (!state?.proofActive && observed.providerOpened === null))) {
      run.receipt.lastUnknown = incoming.messageId;
      run.receipt.unknownMessages++;
      run.receipt.unknownReason ||= observed.purchaseConflict ? "PURCHASE_EVIDENCE_CONFLICT"
        : observed.priceCents === null ? "PRICE_UNKNOWN" : "OPEN_UNKNOWN";
    }
    if (old && hashCanonicalJson(old.payload) === hashCanonicalJson(fact)
      && hashCanonicalJson(oldObserved) === hashCanonicalJson(observed)) continue;
    const row = contributionById.get(fact.mediaId);
    if (legacy && row && (!row.factBaseline || row.factBaseline.legacyPending === true)) pendingLegacy.add(fact.mediaId);
    const baseline = baselines.get(fact.mediaId) || counters(row?.factBaseline || (!legacy ? row : null) || zero());
    for (const field of COUNTS) {
      baseline[field] += fact[field] - Number(old?.payload?.[field] || 0);
      if (!Number.isSafeInteger(baseline[field]) || baseline[field] < 0 || baseline[field] > 2_000_000_000) fail("MEDIA_USAGE_FACT_CONFLICT", source.sourceKey, "aggregate overflow or missing baseline");
    }
    baseline.uniqueBuyers = baseline.soldCount > 0 ? 1 : 0;
    if (fact.lastSoldAt && (!baseline.lastSoldAt || fact.lastSoldAt > baseline.lastSoldAt)) baseline.lastSoldAt = fact.lastSoldAt;
    if (!baseline.soldCount) baseline.lastSoldAt = null;
    baselines.set(fact.mediaId, baseline); changed.push({ fact, observed });
  }
  const active = mediaIds.length ? await tx.creatorMediaAsset.findMany({ where: { agencyId, creatorId, catalogActive: true, mediaId: { in: mediaIds } }, select: { mediaId: true }, take: mediaIds.length }) : [];
  const activeIds = new Set(active.map(row => row.mediaId));
  if (changed.length) {
    await tx.$executeRawUnsafe(`INSERT INTO "CreatorMediaUsageFact"
      (id,"agencyId","creatorId","sourceKey","sourceMessageId","mediaId",payload,"observedPayload",purchased,"sourceRevision","lastSeenRunId","createdAt","updatedAt")
      SELECT page.id,$1,$2,$3,page."messageId",page."mediaId",page.payload,page.observed,page.purchased,$5,$6,clock_timestamp(),clock_timestamp()
      FROM jsonb_to_recordset($4::jsonb) AS page(id text,"messageId" text,"mediaId" text,payload jsonb,observed jsonb,purchased boolean)
      ON CONFLICT ("creatorId","sourceKey","sourceMessageId","mediaId") DO UPDATE SET payload=EXCLUDED.payload,"observedPayload"=EXCLUDED."observedPayload",purchased=EXCLUDED.purchased,
        "sourceRevision"=EXCLUDED."sourceRevision","lastSeenRunId"=EXCLUDED."lastSeenRunId","updatedAt"=EXCLUDED."updatedAt"`,
    agencyId, creatorId, source.sourceKey, JSON.stringify(changed.map(({ fact, observed }) => ({ id: crypto.randomUUID(), messageId: fact.messageId, mediaId: fact.mediaId, payload: fact, observed, purchased: Boolean(fact.soldCount) }))), source.sourceRevision, source.factPage.runId);
  }
  await mediaEvidence.refreshEvidenceCompleteness(tx, { agencyId, creatorId, sourceKey: source.sourceKey,
    messageIds: [...new Set([...source.facts.map(fact => fact.messageId), ...(source.messageMediaEvidence || []).map(row => row.messageId)])] });
  if (activate) for (const row of legacyRows) {
    pendingLegacy.add(row.mediaId);
    if (!baselines.has(row.mediaId)) baselines.set(row.mediaId, counters(row.factBaseline || zero()));
  }
  // A full traversal on a stale PC does not explain old positive purchase
  // evidence whose message identities were never stored by the aggregate API.
  // Keep that exact old projection until facts account for it. This is a
  // conservative migration hold, never a max(old,new) accounting projection.
  const unexplainedLegacy = activate && legacyRows.some(row => ["sentCount", "soldCount"]
    .some(field => baselines.get(row.mediaId)[field] < Number(row[field] || 0)));
  if (unexplainedLegacy) activate = false;
  const affected = [...baselines.keys()];
  if (affected.length) {
    const lastRows = await tx.$queryRawUnsafe(`SELECT k."mediaId",(SELECT f.payload->>'lastSoldAt'
      FROM "CreatorMediaUsageFact" f WHERE f."creatorId"=$2 AND f."sourceKey"=$3 AND f."mediaId"=k."mediaId" AND f.purchased
        AND f.payload->>'lastSoldAt' IS NOT NULL
      ORDER BY (f.payload->>'lastSoldAt') DESC LIMIT 1) at FROM unnest($4::text[]) k("mediaId") WHERE $1::text IS NOT NULL`, agencyId,creatorId,source.sourceKey,affected);
    for (const row of lastRows) baselines.get(row.mediaId).lastSoldAt = row.at || null;
  }

  let projectionRows = [];
  if (affected.length) {
    await tx.creatorMediaAsset.createMany({ data: affected.map(mediaId => ({ id: crypto.randomUUID(), agencyId, creatorId, mediaId,
      catalogActive: false, sortingStatus: "UNSORTED", firstSeenAt: storedAt, lastSeenAt: storedAt })), skipDuplicates: true });
    const assets = await tx.creatorMediaAsset.findMany({ where: { agencyId, creatorId, mediaId: { in: affected } }, select: { id: true, mediaId: true }, take: affected.length });
    const assetIds = new Map(assets.map(row => [row.mediaId, row.id]));
    const rows = affected.map(mediaId => ({ id: crypto.randomUUID(), mediaId, assetId: assetIds.get(mediaId),
      factBaseline: { ...baselines.get(mediaId), legacyPending: !activate && pendingLegacy.has(mediaId) },
      ...(!activate && pendingLegacy.has(mediaId) ? counters(contributionById.get(mediaId)) : baselines.get(mediaId)) }));
    await tx.$executeRawUnsafe(`INSERT INTO "CreatorMediaUsageContribution"
      (id,"agencyId","creatorId","sourceKey","sourceRevision","assetId","mediaId","factBaseline","sentCount","soldCount","notOpenedCount","freeCount","revenueCents","revenueUnknownCount","uniqueBuyers","lastSoldAt","capturedAt","createdAt","updatedAt")
      SELECT p.id,$1,$2,$3,$5,p."assetId",p."mediaId",p."factBaseline",p."sentCount",p."soldCount",p."notOpenedCount",p."freeCount",p."revenueCents",p."revenueUnknownCount",p."uniqueBuyers",p."lastSoldAt",$6,clock_timestamp(),clock_timestamp()
      FROM jsonb_to_recordset($4::jsonb) AS p(id text,"assetId" text,"mediaId" text,"factBaseline" jsonb,"sentCount" int,"soldCount" int,"notOpenedCount" int,"freeCount" int,"revenueCents" int,"revenueUnknownCount" int,"uniqueBuyers" int,"lastSoldAt" timestamptz)
      ON CONFLICT ("creatorId","sourceKey","mediaId") DO UPDATE SET "assetId"=EXCLUDED."assetId","sourceRevision"=EXCLUDED."sourceRevision",
        "factBaseline"=EXCLUDED."factBaseline","sentCount"=EXCLUDED."sentCount","soldCount"=EXCLUDED."soldCount","notOpenedCount"=EXCLUDED."notOpenedCount",
        "freeCount"=EXCLUDED."freeCount","revenueCents"=EXCLUDED."revenueCents","revenueUnknownCount"=EXCLUDED."revenueUnknownCount","uniqueBuyers"=EXCLUDED."uniqueBuyers","lastSoldAt"=EXCLUDED."lastSoldAt",
        "capturedAt"=GREATEST("CreatorMediaUsageContribution"."capturedAt",EXCLUDED."capturedAt"),"updatedAt"=EXCLUDED."updatedAt"`,
    agencyId, creatorId, source.sourceKey, JSON.stringify(rows), source.sourceRevision, storedAt);
    projectionRows = rows.map(row => ({ mediaId: row.mediaId, before: contributionById.get(row.mediaId), after: row }));
  }
  if (extended && run.current) {
    const complete = terminal && (!legacy || activate);
    run.coverage.latest = { ...source.coverage, capturedAt: source.capturedAt.toISOString(), complete,
      delivered: source.factPage.done && (!legacy || activate) };
    run.coverage.unknownMessageCount = Math.max(source.coverage.unknownCount, run.receipt.unknownMessages);
    run.coverage.unknownReason = run.receipt.unknownReason
      || (run.coverage.unknownMessageCount ? "MESSAGE_EVIDENCE_INCOMPLETE" : null);
    if (complete) {
      const old = run.coverage.fullCoverage;
      // Replaying the same full scan after receipt expiry, or delivering a
      // later delta of it, must not renew the full-history timestamp.
      if (!old?.completedAt || old.epoch !== source.coverage.epoch || old.completedAt < source.coverage.completedAt) {
        run.coverage.completedAt = now.toISOString();
        run.coverage.fullCoverage = run.coverage.latest;
      }
    }
  }
  run.coverage.awaitingCompleteReason = legacy && !activate
    ? (unexplainedLegacy || state?.coverage?.awaitingCompleteReason === "LEGACY_EVIDENCE_UNEXPLAINED" ? "LEGACY_EVIDENCE_UNEXPLAINED" : "COMPLETE_MANIFEST_REQUIRED") : null;
  await tx.creatorMediaUsageSourceState.upsert({ where: { creatorId_sourceKey: { creatorId, sourceKey: source.sourceKey } },
    create: { ...scope, sourceRevision: source.sourceRevision, capturedAt: storedAt, coverage: run.coverage, factProtocol: legacy && !activate ? 0 : 2 },
    update: { ...(run.current ? { sourceRevision: source.sourceRevision, capturedAt: source.capturedAt } : {}),
      coverage: run.coverage, factProtocol: legacy && !activate ? 0 : 2 } });
  const projected = affected.filter(mediaId => activate || !pendingLegacy.has(mediaId));
  if (projected.length) {
    await financialMedia.applyContributionDeltas(tx, { agencyId, creatorId }, projectionRows.filter(row => projected.includes(row.mediaId)));
    await publishMediaResult({ db: tx, agencyId, creatorId, kind: "USAGE_FACTS", entityId: `usage:${source.sourceKey}`,
      state: { runId: source.factPage.runId, pageHash: source.factPage.pageHash, baseline: [...baselines] } });
  }
  const coverageChanged = extended && run.current
    && hashCanonicalJson(state?.coverage?.latest || null) !== hashCanonicalJson(run.coverage.latest);
  if ((evidenceChanged || coverageChanged) && !projected.length) await publishMediaResult({ db: tx, agencyId, creatorId,
    kind: "USAGE_FACTS", entityId: `usage:${source.sourceKey}`,
    state: { runId: source.factPage.runId, page: source.factPage.pageNumber,
      complete: run.coverage.latest?.complete, mediaEvidenceHash: source.factPage.mediaEvidenceHash } });
  return { accepted: true, stale: false, acceptedItems: changed.length, missingMediaIds: mediaIds.filter(id => !activeIds.has(id)),
    awaitingCompleteSource: legacy && !activate, awaitingCompleteReason: run.coverage.awaitingCompleteReason };
}

module.exports = { normalizeUsageFactSource, mergeUsageFactSourceTx };
