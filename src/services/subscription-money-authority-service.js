"use strict";
const { createHash, randomUUID } = require("node:crypto");
const { parseStrictIsoDateTime } = require("./strict-date-time");
const { hashCanonicalJson } = require("./realtime-receipt-hash");
const { isCanonicalUsdCurrency } = require("./usd-money-contract");
const VERSION = 1;
const START_TYPES = new Set(["SUBSCRIBED_FREE", "SUBSCRIBED_PAID", "SUBSCRIBED_UNKNOWN"]);
const lifecycle = type => START_TYPES.has(type) ? "START" : String(type || "UNKNOWN");
const known = (amount, currency) => isCanonicalUsdCurrency(currency) && Number.isSafeInteger(amount) && amount >= 0;
const identityKey = fact => fact.externalNotificationId ? `notification:${fact.externalNotificationId}` : fact.externalTransactionId ? `transaction:${fact.externalTransactionId}` : `legacy:${fact.fingerprint}`;
function aliases(fact) {
  return [
    ...(fact.externalNotificationId ? [{ kind: "NOTIFICATION", value: fact.externalNotificationId, lifecycle: "" }] : []),
    ...(fact.externalTransactionId ? [{ kind: "TRANSACTION", value: fact.externalTransactionId, lifecycle: lifecycle(fact.eventType) }] : []),
  ];
}
function sourceRow(fact, context) {
  return context?.observations?.find(row => row.identityKey === identityKey(fact)) || null;
}
function trustedRevision(row, fact) {
  const revision = row?.providerRevision;
  if (row?.subscriptionEvidenceVersion !== 1 || revision?.version !== 1 || !known(fact.observedPriceCents, fact.currency)) return null;
  const at = parseStrictIsoDateTime(revision.at), evidence = row.sourceEvidence || {};
  if (!at || +at > Date.now() + 30000) return null;
  const source = revision.source;
  let comparable;
  if (["transaction.updatedAt", "transaction.sourceUpdatedAt"].includes(source)) {
    const original = parseStrictIsoDateTime(evidence.providerRevisionAt);
    if (!original || +original !== +at || evidence.providerRevisionSource !== source
      || !fact.externalTransactionId || evidence.providerTransactionId !== fact.externalTransactionId
      || evidence.providerTransactionAmountCents !== fact.observedPriceCents || evidence.providerTransactionCurrency !== "USD") return null;
    comparable = `transaction:${fact.externalTransactionId}`;
  } else return null;
  return { version: 1, at: at.toISOString(), source, comparable };
}
async function findCanonical(db, job, fact) {
  const matches = new Map();
  for (const alias of aliases(fact)) {
    const rows = await db.$queryRawUnsafe(`SELECT e.* FROM "CreatorSubscriptionIdentity" a JOIN "CreatorSubscriptionEvent" e ON e.id=a."canonicalEventId" AND e."creatorId"=a."creatorId"
      WHERE a."agencyId"=$1 AND a."creatorId"=$2 AND a."identityKind"=$3 AND a."identityValue"=$4 AND a.lifecycle=$5`, job.agencyId, job.creatorId, alias.kind, alias.value, alias.lifecycle);
    for (const row of rows) matches.set(row.id, row);
  }
  // Existing IDs/FKs are retained, including pre-migration rows. A transaction
  // collision is never resolved by whichever row happened to be loaded first.
  const rows = await db.creatorSubscriptionEvent.findMany({ where: { agencyId: job.agencyId, creatorId: job.creatorId, OR: [
    { eventFingerprint: fact.fingerprint },
    ...(fact.externalNotificationId ? [{ externalNotificationId: fact.externalNotificationId }] : []),
    ...(fact.externalTransactionId ? [{ externalTransactionId: fact.externalTransactionId, eventType: { in: lifecycle(fact.eventType) === "START" ? [...START_TYPES] : [fact.eventType] } }] : []),
  ] } });
  for (const row of rows) matches.set(row.id, row);
  if (matches.size > 1) {
    const exactNotification = fact.externalNotificationId && [...matches.values()].filter(row => row.externalNotificationId === fact.externalNotificationId);
    if (exactNotification?.length === 1 && exactNotification[0].externalTransactionId && exactNotification[0].externalTransactionId === fact.externalTransactionId) return { row: { ...exactNotification[0], fanRecordId: exactNotification[0].fanRecordId ?? exactNotification[0].fanId ?? null }, ambiguousTransaction:true };
    return { conflict: true, rows: [...matches.values()] };
  }
  const row = [...matches.values()][0] || null;
  if (row && ((row.externalNotificationId && fact.externalNotificationId && row.externalNotificationId !== fact.externalNotificationId)
    || (row.externalTransactionId && fact.externalTransactionId && row.externalTransactionId !== fact.externalTransactionId))) return { conflict: true, rows: [row] };
  return { row: row && { ...row, fanRecordId: row.fanRecordId ?? row.fanId ?? null } };
}
async function scanAuthority(db, job, context, existing) {
  if (!existing?.moneyConflict || !context?.verifiedSource || context.live || context.sourcePhase !== "all_reconciliation") return null;
  const stored = await db.jobInstance.findFirst({ where: { id: job.id, creatorId: job.creatorId, agencyId: job.agencyId } });
  const p = stored?.params || {};
  if (!stored || stored.jobKey !== "catchup_notifications_scan" || stored.status !== "CLAIMED"
    || p.manualNotificationScan !== true || p.manualNotificationScanVersion !== 1 || !p.manualRunToken || !p.requestedByUserId
    || p.notificationMode !== "full" || p.notificationFrontierVersion !== 4 || !p.collectionGeneration
    || p.collectionGeneration !== job.params?.collectionGeneration
    || +new Date(stored.createdAt) <= +new Date(existing.moneyConflictAt)) return null;
  // A full traversal's phase/cursor/digest are verified by recordNotificationPageProgress
  // in the SAME source transaction. No accepted page can be reused under a new job.
  return { kind: "AUTHORIZED_SCAN", at: new Date(stored.createdAt), id: stored.id };
}
function decision(row, overrides = {}) {
  return { identityKey: row.identityKey, status: row.outcome, observationId: row.id,
    canonicalEventId: row.canonicalEventId || null, canonicalAmountCents: row.canonicalAmountCents ?? null,
    moneyConflict: row.moneyConflict === true, reasonCode: row.reasonCode || null, ...overrides };
}
async function providerRevisionWatermark(db, job, existing, revision) {
  if (!existing || !revision) return null;
  // Scan adjudication and identity enrichment must not erase an accepted
  // provider version. Legacy sourceUpdatedAt has no proven provenance.
  const [row] = await db.$queryRawUnsafe(`SELECT MAX(("providerRevision"->>'at')::timestamptz) AS at
    FROM "CreatorSubscriptionObservation" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "canonicalEventId"=$3
      AND outcome IN ('APPLIED','ENRICHED') AND "providerRevision"->>'comparable'=$4`,job.agencyId,job.creatorId,existing.id,revision.comparable);
  const current = existing.moneyAuthorityKind === "PROVIDER_REVISION" && existing.moneyAuthorityId === revision.comparable ? existing.moneyAuthorityAt : null;
  const values = [row?.at,current].filter(Boolean).map(value=>+new Date(value));
  return values.length ? Math.max(...values) : null;
}
async function storeObservation(db, { job, fact, source, key, canonical, status, reason, revision, now, conflict, evidence }) {
  const row = { id: randomUUID(), agencyId: job.agencyId, creatorId: job.creatorId, canonicalEventId: canonical?.id || null,
    observationKey: key, identityKey: source?.identityKey || identityKey(fact), amountCents: source?.observedMoney?.amountCents ?? fact.observedPriceCents ?? fact.amountCents ?? null,
    currency: source?.observedMoney?.currency ?? source?.currency ?? fact.currency ?? null, eventType: fact.eventType || source?.eventType || null,
    providerRevision: revision, evidence: evidence || { sourceEvidence: source?.sourceEvidence || {}, normalizerVersion: source?.normalizerVersion || null,
      externalNotificationId: fact.externalNotificationId || null, externalTransactionId: fact.externalTransactionId || null },
    outcome: status, reasonCode: reason || null, canonicalAmountCents: canonical?.observedPriceCents ?? null,
    moneyConflict: conflict === true, sourceJobId: job.sourceJobId === null ? null : job.id, firstObservedAt: now };
  await db.$executeRawUnsafe(`INSERT INTO "CreatorSubscriptionObservation"(id,"agencyId","creatorId","canonicalEventId","observationKey","identityKey","amountCents",currency,"eventType","providerRevision",evidence,outcome,"reasonCode","canonicalAmountCents","moneyConflict","sourceJobId","firstObservedAt")
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,$17)`, row.id,row.agencyId,row.creatorId,row.canonicalEventId,row.observationKey,row.identityKey,row.amountCents,row.currency,row.eventType,JSON.stringify(row.providerRevision),JSON.stringify(row.evidence),row.outcome,row.reasonCode,row.canonicalAmountCents,row.moneyConflict,row.sourceJobId,row.firstObservedAt);
  return row;
}
async function persistSubscriptionFacts(db, { facts, job, deviceId, fanRecordIds, now, buildData, context = null }) {
  const report = { inserted: 0, updated: 0, unchanged: 0, rejected: 0, canonicalIds: [], previousRows: [], subscriptionDecisions: [] };
  const ids = new Set();
  for (const fact of facts) {
    const source = sourceRow(fact, context), revision = trustedRevision(source, fact), found = await findCanonical(db, job, fact);
    let existing = found.row, status = "DUPLICATE", reason = null, canonical = existing;
    const authority = await scanAuthority(db, job, context, existing);
    const key = hashCanonicalJson(["subscription-observation-v1", [existing?.stableIdentityKind || aliases(fact)[0]?.kind || "LEGACY_ROW",existing?.stableIdentityValue || aliases(fact)[0]?.value || existing?.id || fact.fingerprint,existing?.stableIdentityLifecycle ?? aliases(fact)[0]?.lifecycle ?? ""], lifecycle(fact.eventType), fact.eventType,
      fact.observedPriceCents ?? null, fact.currency ?? null, revision, aliases(fact), found.conflict ? "IDENTITY_CONFLICT" : null, authority?.id || null]);
    const prior = (await db.$queryRawUnsafe('SELECT * FROM "CreatorSubscriptionObservation" WHERE "creatorId"=$1 AND "observationKey"=$2',job.creatorId,key))[0];
    if (prior) {
      if (prior.canonicalEventId) ids.add(prior.canonicalEventId);
      report.unchanged++;
      report.subscriptionDecisions.push(decision(prior, prior.resolvedAt || prior.outcome !== "REJECTED" ? {
        status: "DUPLICATE", canonicalAmountCents: existing?.observedPriceCents ?? prior.canonicalAmountCents ?? null,
        moneyConflict: existing?.moneyConflict === true, reasonCode: prior.resolvedAt ? "ADJUDICATED_OBSERVATION_REPLAY" : "OBSERVATION_ALREADY_RETAINED" } : {}));
      continue;
    }
    if (found.conflict) {
      reason = "SUBSCRIPTION_IDENTITY_CONFLICT"; status = "REJECTED"; report.rejected++;
    } else if (!existing && !aliases(fact).length) {
      reason = "SUBSCRIPTION_EXPLICIT_IDENTITY_REQUIRED"; status = "REJECTED"; report.rejected++;
    } else if (!isCanonicalUsdCurrency(fact.currency)) {
      reason = "UNSUPPORTED_CURRENCY"; status = "REJECTED"; report.rejected++;
    } else {
      let data = buildData(fact);
      const watermark = await providerRevisionWatermark(db,job,existing,revision);
      const staleRevision = revision && watermark !== null && (+new Date(revision.at) < watermark
        || (existing?.moneyAuthorityKind === "AUTHORIZED_SCAN" && +new Date(revision.at) <= watermark));
      const acceptedRevision = staleRevision ? null : revision;
      const incomingKnown = known(fact.observedPriceCents, fact.currency), existingKnown = existing && known(existing.observedPriceCents, existing.currency);
      const identityEnrichment = existing && ((!existing.externalNotificationId && fact.externalNotificationId) || (!existing.externalTransactionId && fact.externalTransactionId));
      let resolved = false, write = false;
      if (!existing) { status = "APPLIED"; write = true; }
      else if (existingKnown && !incomingKnown) {
        status = "DUPLICATE"; reason = "KNOWN_SUBSCRIPTION_MONEY_RETAINED";
      } else if (!existingKnown && incomingKnown) { status = "ENRICHED"; write = true; }
      else if (existingKnown && incomingKnown && existing.observedPriceCents !== fact.observedPriceCents) {
        const comparable = revision && existing.moneyAuthorityKind === "PROVIDER_REVISION" && existing.moneyAuthorityId === revision.comparable && existing.moneyAuthorityAt;
        if (authority || !staleRevision && comparable && +new Date(revision.at) > +new Date(existing.moneyAuthorityAt)) { status = "APPLIED"; write = true; resolved = existing.moneyConflict; }
        else if (staleRevision) { reason = "STALE_PROVIDER_REVISION"; }
        else { status = "CONFLICT_RETAINED"; reason = "SUBSCRIPTION_PRICE_CONFLICT";
          canonical = await db.creatorSubscriptionEvent.update({where:{id:existing.id},data:{moneyConflict:true,moneyConflictAt:now}});
        }
      } else {
        const anchors = acceptedRevision && (existing.moneyAuthorityKind !== "PROVIDER_REVISION" || existing.moneyAuthorityId !== revision.comparable || +new Date(revision.at) > +new Date(existing.moneyAuthorityAt));
        if (authority || anchors || identityEnrichment) {
          status = "ENRICHED"; write = true;
          const newerComparable = acceptedRevision && existing.moneyAuthorityKind === "PROVIDER_REVISION" && existing.moneyAuthorityId === revision.comparable
            && existing.moneyAuthorityAt && +new Date(revision.at) > +new Date(existing.moneyAuthorityAt);
          resolved = existing.moneyConflict && (!!authority || !!newerComparable);
        }
        else { reason = staleRevision ? "STALE_PROVIDER_REVISION" : "SAME_SUBSCRIPTION_MONEY"; }
      }
      if (write) {
        const first = aliases(fact)[0];
        data = { ...data, ...(existing ? { eventFingerprint: existing.eventFingerprint,
          externalNotificationId: existing.externalNotificationId || data.externalNotificationId,
          externalTransactionId: existing.externalTransactionId || data.externalTransactionId,
          fanRecordId: data.fanRecordId || existing.fanRecordId,
          fanOnlyFansUserIdAtEvent: data.fanOnlyFansUserIdAtEvent || existing.fanOnlyFansUserIdAtEvent,
          fanUsernameAtEvent: data.fanUsernameAtEvent || existing.fanUsernameAtEvent,
          fanDisplayNameAtEvent: data.fanDisplayNameAtEvent || existing.fanDisplayNameAtEvent,
          fanAvatarUrlAtEvent: data.fanAvatarUrlAtEvent || existing.fanAvatarUrlAtEvent } : {
            eventFingerprint: createHash("sha256").update(JSON.stringify(["subscription-identity-v1",job.creatorId,first])).digest("hex") }),
          stableIdentityKind: existing?.stableIdentityKind || first?.kind || "LEGACY_ROW",
          stableIdentityValue: existing?.stableIdentityValue || first?.value || existing?.id,
          stableIdentityLifecycle: existing?.stableIdentityLifecycle ?? first?.lifecycle ?? "",
          moneyAuthorityKind: authority ? "AUTHORIZED_SCAN" : acceptedRevision ? "PROVIDER_REVISION" : existing?.moneyAuthorityKind || "OBSERVATION",
          moneyAuthorityAt: authority?.at || (acceptedRevision ? new Date(acceptedRevision.at) : existing?.moneyAuthorityAt || null),
          moneyAuthorityId: authority?.id || acceptedRevision?.comparable || existing?.moneyAuthorityId || null,
          sourceUpdatedAt: acceptedRevision ? new Date(acceptedRevision.at) : existing?.sourceUpdatedAt || null,
          moneyConflict: resolved ? false : existing?.moneyConflict || false,
          moneyConflictAt: resolved ? null : existing?.moneyConflictAt || null };
        if (existing) {
          delete data.id; delete data.createdAt;
          canonical = await db.creatorSubscriptionEvent.update({where:{id:existing.id},data}); report.updated++; report.previousRows.push(existing);
        } else { canonical = await db.creatorSubscriptionEvent.create({data}); report.inserted++; }
      } else report.unchanged++;
      if (canonical) {
        ids.add(canonical.id);
        for (const alias of aliases(fact).filter(alias=>!found.ambiguousTransaction || alias.kind !== "TRANSACTION")) await db.$executeRawUnsafe(`INSERT INTO "CreatorSubscriptionIdentity"(id,"agencyId","creatorId","identityKind","identityValue",lifecycle,"canonicalEventId")
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT("creatorId","identityKind","identityValue",lifecycle) DO NOTHING`,randomUUID(),job.agencyId,job.creatorId,alias.kind,alias.value,alias.lifecycle,canonical.id);
      }
      const row = await storeObservation(db,{job,fact,source,key,canonical,status,reason,revision,now,conflict:canonical?.moneyConflict});
      if (resolved) await db.$executeRawUnsafe(`UPDATE "CreatorSubscriptionObservation" SET "resolvedAt"=$3,"resolvedByObservationId"=$4
        WHERE "creatorId"=$1 AND "canonicalEventId"=$2 AND outcome='CONFLICT_RETAINED' AND "resolvedAt" IS NULL`,job.creatorId,canonical.id,now,row.id);
      report.subscriptionDecisions.push(decision(row));
      continue;
    }
    const row = await storeObservation(db,{job,fact,source,key,canonical,status,reason,revision,now,conflict:canonical?.moneyConflict});
    report.subscriptionDecisions.push(decision(row));
  }
  report.canonicalIds = [...ids]; return report;
}
async function retainRejectedSubscription(db,{job,source,now}) {
  const fact = { externalNotificationId:source.notificationId,externalTransactionId:source.transactionId,fingerprint:source.identityKey,eventType:source.eventType === "paid_subscribed" ? "SUBSCRIBED_PAID" : source.eventType === "free_subscribed" ? "SUBSCRIBED_FREE" : "SUBSCRIBED_UNKNOWN",observedPriceCents:source.amountCents,currency:source.currency };
  const found=await findCanonical(db,job,fact),canonical=found.row;
  const key=hashCanonicalJson(["subscription-rejected-v1",source.identityKey,source.eventType,source.amountCents,source.currency,source.reasonCode,source.sourceEvidence]);
  const prior=(await db.$queryRawUnsafe('SELECT * FROM "CreatorSubscriptionObservation" WHERE "creatorId"=$1 AND "observationKey"=$2',job.creatorId,key))[0];
  if(prior)return decision(prior);
  return decision(await storeObservation(db,{job,fact,source,key,canonical,status:"REJECTED",reason:source.reasonCode||"SUBSCRIPTION_EVIDENCE_REJECTED",revision:null,now,conflict:canonical?.moneyConflict}));
}
async function retainSubscriptionReclassification(db,{job,source,now}) {
  if(!source.notificationId)return null;
  let canonical=await db.creatorSubscriptionEvent.findFirst({where:{agencyId:job.agencyId,creatorId:job.creatorId,externalNotificationId:source.notificationId}});
  if(!canonical)return null;
  const key=hashCanonicalJson(["subscription-reclassification-v1",canonical.id,source.identityKey,source.category,source.eventType,source.disposition,source.observedMoney||null,source.sourceEvidence]);
  const prior=(await db.$queryRawUnsafe('SELECT * FROM "CreatorSubscriptionObservation" WHERE "creatorId"=$1 AND "observationKey"=$2',job.creatorId,key))[0];
  if(prior)return decision(prior,prior.resolvedAt?{status:"DUPLICATE",canonicalAmountCents:canonical.observedPriceCents,moneyConflict:canonical.moneyConflict,reasonCode:"ADJUDICATED_OBSERVATION_REPLAY"}:{});
  canonical=await db.creatorSubscriptionEvent.update({where:{id:canonical.id},data:{moneyConflict:true,moneyConflictAt:now}});
  return decision(await storeObservation(db,{job,source,key,canonical,fact:{externalNotificationId:source.notificationId,externalTransactionId:source.transactionId,eventType:source.eventType,observedPriceCents:source.amountCents,currency:source.currency},status:"CONFLICT_RETAINED",reason:"SUBSCRIPTION_RECLASSIFICATION_CONFLICT",revision:null,now,conflict:true}));
}
async function readSubscriptionPageOutcomes({db,agencyId,creatorId,jobId,scanRunId,page,expectedPayloadChecksum = null}) {
  const key=`notification-source-page:${hashCanonicalJson([agencyId,creatorId,jobId])}:run:${scanRunId}:source-page:${page}:v1`;
  // The source ledger historically hashes stable JSON rather than realtime JSON;
  // both encode primitive arrays identically, and the SQL scope is always explicit.
  const rows=await db.$queryRawUnsafe(`SELECT r.outcomes AS "subscriptionOutcomes",b."payloadChecksum" FROM "AnalyticsIngestBatch" b
    LEFT JOIN "CreatorSubscriptionPageReceipt" r ON r."batchId"=b.id
    WHERE b."agencyId"=$1 AND b."creatorId"=$2 AND b."idempotencyKey"=$3`,agencyId,creatorId,key);
  if(rows[0] && expectedPayloadChecksum && rows[0].payloadChecksum !== expectedPayloadChecksum) throw Object.assign(new Error("SUBSCRIPTION_OUTCOME_PAYLOAD_MISMATCH"),{code:"SUBSCRIPTION_OUTCOME_PAYLOAD_MISMATCH",status:409});
  return rows[0]?.subscriptionOutcomes||null;
}
async function readSubscriptionMoneyConflicts({db,agencyId,creatorId,from,to}) {
  const rows=await db.$queryRawUnsafe(`SELECT e.id AS "canonicalEventId",e."fanOnlyFansUserIdAtEvent" AS "fanId",e."observedPriceCents" AS "amountCents",e.currency,e."eventType",e."occurredAt",e."moneyConflictAt",e."moneyConflict",
      EXISTS(SELECT 1 FROM "NotificationFactReceipt" f WHERE f."agencyId"=e."agencyId" AND f."creatorId"=e."creatorId" AND f.kind='CreatorSubscriptionEvent' AND f."factId"=e.id) AS "receiptPending"
    FROM "CreatorSubscriptionEvent" e WHERE e."agencyId"=$1 AND e."creatorId"=$2
      AND (e."moneyConflict" OR e."moneyAuthorityKind" IN ('PROVIDER_REVISION','AUTHORIZED_SCAN'))
      AND ($3::timestamp IS NULL OR e."occurredAt">=$3) AND ($4::timestamp IS NULL OR e."occurredAt"<$4)`,agencyId,creatorId,from||null,to||null);
  const {canonicalReceiptIdentity}=require("./subscription-receipt-projection-service");
  const hashes=rows.map(row=>canonicalReceiptIdentity(agencyId,creatorId,row.canonicalEventId));
  const receipts=hashes.length ? await db.creatorSubscriptionLedger.findMany({where:{agencyId,creatorId,source:"canonical_subscription_fact",eventHash:{in:hashes}},select:{id:true,eventHash:true,sourceId:true,amountCents:true,currency:true}}) : [];
  const byHash=new Map(receipts.map(row=>[row.eventHash,row])), result=[], conflictReceipts=new Set(), canonicalByReceipt=new Map();
  rows.forEach((row,index)=>{
    const receipt=byHash.get(hashes[index]);
    if(receipt)canonicalByReceipt.set(receipt.id,row.canonicalEventId);
    if(row.moneyConflict){result.push({...row,sourceId:receipt?.sourceId||null,moneyState:"CONFLICT"});if(receipt)conflictReceipts.add(receipt.id);}
    else if(known(row.amountCents,row.currency) && ((receipt && receipt.amountCents !== row.amountCents)
      || (!receipt && row.amountCents>0 && row.receiptPending && ["SUBSCRIBED_PAID","RENEWED","RESUBSCRIBED"].includes(row.eventType))))
      result.push({...row,sourceId:receipt?.sourceId||null,moneyState:"RECONCILING"});
  });
  // The receipt and Traffic publication are separate durable stages. Compare
  // their actual facts in this read snapshot, including a deleted receipt whose
  // old contribution has not yet been subtracted by the Traffic consumer.
  const pending=await db.$queryRawUnsafe(`SELECT COALESCE(r.id,p.id) AS id,r."sourceId",r."fanId",r."occurredAt",r."amountCents",p.fact,
      (r.id IS NOT NULL AND r.currency='USD' AND r."amountCents">0) AS positive
    FROM "CreatorSubscriptionLedger" r FULL OUTER JOIN "TrafficReceiptProjection" p ON p.id=r.id AND p."agencyId"=r."agencyId" AND p."creatorId"=r."creatorId"
    WHERE COALESCE(r."agencyId",p."agencyId")=$1 AND COALESCE(r."creatorId",p."creatorId")=$2
      AND CASE WHEN r.id IS NOT NULL AND r.currency='USD' AND r."amountCents">0 THEN
        COALESCE(p.fact,'{}'::jsonb)->>'amount' IS DISTINCT FROM r."amountCents"::text
        OR COALESCE(p.fact,'{}'::jsonb)->>'source' IS DISTINCT FROM COALESCE(r."sourceId",'')
        OR COALESCE(p.fact,'{}'::jsonb)->>'fan' IS DISTINCT FROM r."fanId"
        OR COALESCE(p.fact,'{}'::jsonb)->>'period' IS DISTINCT FROM to_char(r."occurredAt",'YYYY-MM-DD')
      ELSE COALESCE(p.fact,'{}'::jsonb) <> '{}'::jsonb END`,agencyId,creatorId);
  for(const receipt of pending) {
    if(conflictReceipts.has(receipt.id))continue;
    const states=[];
    if(receipt.positive)states.push({sourceId:receipt.sourceId||null,fanId:receipt.fanId,occurredAt:receipt.occurredAt,amountCents:receipt.amountCents});
    if(receipt.fact?.period)states.push({sourceId:receipt.fact.source||null,fanId:receipt.fact.fan,occurredAt:new Date(`${receipt.fact.period}T00:00:00.000Z`),amountCents:receipt.fact.amount});
    for(const state of states)if((!from||+new Date(state.occurredAt)>=+from)&&(!to||+new Date(state.occurredAt)<+to))
      result.push({...state,canonicalEventId:canonicalByReceipt.get(receipt.id)||`receipt:${receipt.id}`,moneyState:"RECONCILING"});
  }
  return result;
}

module.exports={VERSION,lifecycle,persistSubscriptionFacts,retainRejectedSubscription,retainSubscriptionReclassification,readSubscriptionPageOutcomes,readSubscriptionMoneyConflicts,trustedRevision};
