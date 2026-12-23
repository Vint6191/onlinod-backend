"use strict";

// The Data Change Processor coordinates existing fact owners. Delivery ACK is
// still returned only after the same fenced transaction commits facts, their
// durable consequences and live-sync receipt. No empty intermediary queue may
// advance the financial delivery watermark.
const crypto = require("node:crypto");
const { ingestNotificationFacts, normalizeEvent: normalizeNotificationFact } = require("./notification-facts-service");
const { recordNotificationSocketEvent } = require("./notification-sync-state-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { currentCommitContext } = require("./db-commit-kernel");

async function processLiveNotificationBatch({db: tx, creator, member, device, input, recoveryMode = null}) {
    if (currentCommitContext()?.tx !== tx) throw Object.assign(new Error("DATA_CHANGE_OWNER_TRANSACTION_REQUIRED"), {code:"DATA_CHANGE_OWNER_TRANSACTION_REQUIRED"});
    const sourceLedger = require("./notification-source-ledger-service");
    const sourceEnvelopes = input.events.filter(event => event.normalizerVersion != null || event.notificationObservation != null);
    if (sourceEnvelopes.some(event => ![sourceLedger.VERSION, "notification-source-v2"].includes(event.normalizerVersion)
      || !event.notificationObservation || event.notificationObservation.normalizerVersion !== event.normalizerVersion)) {
      throw Object.assign(new Error("Unsupported notification normalizer"), { code: "NOTIFICATION_NORMALIZER_UNSUPPORTED", status: 422 });
    }
    const legacy = sourceEnvelopes.filter(event => event.normalizerVersion === "notification-source-v2");
    if (legacy.length) {
      if (input.normalizerUpgradeProtocol !== 1) throw Object.assign(new Error("Update Desktop to retain legacy notification evidence and request a source repair"), {
        code: "NOTIFICATION_NORMALIZER_UPGRADE_REQUIRED", status: 409,
      });
      if (legacy.length !== input.events.length) throw Object.assign(new Error("Notification normalizer generations cannot share a delivery batch"), {
        code: "NOTIFICATION_NORMALIZER_BATCH_MIXED", status: 422,
      });
      if (!input.delivery) throw Object.assign(new Error("Legacy notification quarantine requires a contiguous delivery receipt"), {
        code: "NOTIFICATION_UPGRADE_DELIVERY_REQUIRED", status: 409,
      });
    }
    if (recoveryMode) {
      const now = await dbAuthorityNow({ db: tx });
      const status = await require("./creator-live-sync-service").inspectDelivery({
        db: tx, agencyId: creator.agencyId, creatorId: creator.id, deviceId: device.id,
        memberId: member.id, accessEpoch: member.accessEpoch, delivery: input.delivery, events: input.events,
        now, writing: recoveryMode === "write", legacy: legacy.length > 0,
        subscriptionIdentity(event) {
          const observation = event.notificationObservation;
          const id = event.notificationId ?? event.externalEventId;
          return {
            required: observation ? observation.category === "subscriptions" : normalizeNotificationFact(event, creator.id).sourceType === "subscriptions",
            identityKey: observation?.identityKey || (id ? "notification:" + id : event.transactionId ? "transaction:" + event.transactionId : null),
          };
        },
      });
      const reconciliation = { ...status, dbNowMs: +now };
      if (recoveryMode === "status" || status.items.every(item => item.status === "ACKED")) return reconciliation;
      if (!status.items.every(item => item.status === "ABSENT")) {
        const code = status.deliveryAck ? "LIVE_DELIVERY_REPLAY_BOUNDARY" : status.items[0]?.reason || "LIVE_RECOVERY_UNPROVEN";
        throw Object.assign(new Error(code), { code, status: 409, reconciliation });
      }
      // Every row is new and both locks are held until the surrounding root
      // commit. Fall through to the sole existing fact owner.
    }
    if (legacy.length) {
      let normalizerUpgrade;
      const now = await dbAuthorityNow({ db: tx });
      const accepted = await require("./creator-live-sync-service").acceptDelivery({
        db: tx, agencyId: creator.agencyId, creatorId: creator.id, deviceId: device.id,
        memberId: member.id, accessEpoch: member.accessEpoch, delivery: input.delivery, events: input.events, now,
        // Original bytes retain their old sequence digest. V2 money/source
        // semantics never run again, including an ACK lost before the upgrade.
        ingest: async () => [],
        beforeAcknowledge: async ({ session }) => {
          normalizerUpgrade = await require("./notification-normalizer-upgrade-service").reconcileLegacyNotificationDelivery({
            db: tx, creator, device, session, delivery: input.delivery, events: input.events, now,
          });
        },
      });
      if (!normalizerUpgrade) throw Object.assign(new Error("Notification upgrade receipt was not committed"), {
        code: "NOTIFICATION_UPGRADE_RECEIPT_REQUIRED", status: 409,
      });
      const items=[];
      for(let index=0;index<input.events.length;index++) {
        const event=input.events[index];
        if(event.notificationObservation?.category!=="subscriptions")continue;
        const entry=input.delivery.entries[index];
        const [receipt]=await tx.$queryRawUnsafe(`SELECT r."subscriptionOutcome",r."sessionId" FROM "CreatorRealtimeReceipt" r JOIN "CreatorRealtimeSession" s ON s.id=r."sessionId"
          WHERE s."agencyId"=$1 AND s."creatorId"=$2 AND s."deviceId"=$3 AND s.incarnation=$4 AND r.seq=$5`,creator.agencyId,creator.id,device.id,input.delivery.sessionId,entry.seq);
        if(receipt?.subscriptionOutcome){items.push(receipt.subscriptionOutcome);continue;}
        const adopted=await require("./subscription-money-authority-service").retainRejectedSubscription(tx,{
          job:{id:`live_${input.batchId}`,agencyId:creator.agencyId,creatorId:creator.id,sourceJobId:null},
          source:{...event.notificationObservation,reasonCode:"NOTIFICATION_NORMALIZER_UPGRADE_REQUIRED"},now});
        const item={...adopted,deliverySeq:entry.seq};
        if(receipt)await tx.$executeRawUnsafe('UPDATE "CreatorRealtimeReceipt" SET "subscriptionOutcome"=$3::jsonb WHERE "sessionId"=$1 AND seq=$2',receipt.sessionId,entry.seq,JSON.stringify(item));
        items.push(item);
      }
      return { ...accepted, normalizerUpgrade, subscriptionOutcomes:{version:1,items} };
    }
    const grouped = new Map();
    const dates = [];
    const sourceEvents=sourceEnvelopes;
    for(const event of sourceEvents){const row=sourceLedger.normalizeObservation(event.notificationObservation);if(row.occurredAt)dates.push(row.occurredAt);}
    for (const raw of input.events.filter(event=>!sourceEvents.includes(event))) {
      const normalized = normalizeNotificationFact(raw, creator.id);
      if (!normalized.sourceType || normalized.rejected) {
        throw Object.assign(new Error(normalized.rejected || "Unsupported live notification event"), {code:"LIVE_NOTIFICATION_EVENT_REJECTED", status:422});
      }
      if (!grouped.has(normalized.sourceType)) grouped.set(normalized.sourceType, []);
      grouped.get(normalized.sourceType).push(raw);
      if (normalized.occurredAt) dates.push(normalized.occurredAt);
    }
    const observedAt = new Date(input.observedAt);
    const rangeFrom = dates.length ? new Date(Math.min(...dates.map((date) => date.getTime())) - 5 * 60 * 1000) : new Date(observedAt.getTime() - 5 * 60 * 1000);
    const rangeTo = dates.length ? new Date(Math.max(...dates.map((date) => date.getTime())) + 5 * 60 * 1000) : new Date(observedAt.getTime() + 5 * 60 * 1000);
    const logicalJob = {
      id: `live_${input.batchId}`,
      agencyId: creator.agencyId,
      creatorId: creator.id,
      sourceJobId: null,
      params: {
        from: rangeFrom.toISOString(),
        to: rangeTo.toISOString(),
        types: [...grouped.keys()],
        notificationMode: "catchup",
      },
    };
        const ingestSource = async () => {
            const batches = ["purchases","tips","subscriptions","likes","comments"].map(type => ({ notificationType: type,
              batchKey: `run:${input.batchId}:page:${type}:${crypto.createHash("sha256").update(`${input.batchId}|source|${type}`).digest("hex").slice(0,24)}`,
              events: sourceEvents.filter(event => event.notificationObservation.category === type && event.notificationObservation.disposition === "FACT").map(event => event.notificationFact),
            }));
            const sourceJob = { ...logicalJob, params: { ...logicalJob.params, types: ["purchases","tips","subscriptions","likes","comments"] } };
            return sourceLedger.ingestNotificationSourcePage({
              db: tx, job: sourceJob, deviceId: device.id, live: true,
              chunk: { schemaVersion:6, normalizerVersion:sourceLedger.VERSION, collectorVersion:"notifications-history-v9-source-ledger",
                scanRunId:input.batchId, page:1, observations:sourceEvents.map(event=>event.notificationObservation), batches, processedRows:sourceEvents.length },
            });
        };
        let latestResults = [];
        const ingest = async () => {
          const results = [];
          if (sourceEvents.length) results.push(await ingestSource());
          for (const [type, events] of grouped) {
            const typeHash = crypto.createHash("sha256").update(`${input.batchId}|${type}`).digest("hex").slice(0,24);
            results.push(await ingestNotificationFacts({ db: tx, job: logicalJob, deviceId: device.id,
              result: { events, notificationType:type, batchKey:`run:${input.batchId}:page:${type}:${typeHash}`,
                finalizeCoverage:false, sourceTimezone:input.sourceTimezone, scanRunId:input.batchId,
                collectorVersion:"notifications-all-v5", schemaVersion:4, coverage:{[type]:{status:"partial"}} },
            }));
          }
          results.push(await require("./live-earnings-projection-service").ingestLive({ db:tx,
            agencyId:creator.agencyId,creatorId:creator.id,deviceId:device.id,events:input.events,
            capturedAt:observedAt,capturedTimes:input.delivery?.entries.map(entry=>entry.capturedAt),now:await dbAuthorityNow({db:tx}) }));
          await recordNotificationSocketEvent({ db:tx, agencyId:creator.agencyId, creatorId:creator.id, deviceId:device.id,
            occurredAt:dates.length ? new Date(Math.max(...dates.map(date=>date.getTime()))) : observedAt });
          latestResults = results;
          return results;
        };
        if (!input.delivery) return { results: await ingest() };
        const accepted = await require("./creator-live-sync-service").acceptDelivery({ db:tx, agencyId:creator.agencyId,
          creatorId:creator.id, deviceId:device.id, memberId:member.id, accessEpoch:member.accessEpoch,
          delivery:input.delivery, events:input.events, now:await dbAuthorityNow({db:tx}), ingest });
        const subscriptionIndexes=input.events.flatMap((event,index)=> {
          const modern=!!event.notificationObservation;
          const legacy=!event.notificationObservation && normalizeNotificationFact(event,creator.id).sourceType === "subscriptions";
          return modern||legacy?[index]:[];
        });
        const items=[];
        let decisions=latestResults.flatMap(result=>result.subscriptionOutcomes?.items || result.subscriptionDecisions || []);
        for(const index of subscriptionIndexes) {
          const entry=input.delivery.entries[index],event=input.events[index];
          const [receipt]=await tx.$queryRawUnsafe(`SELECT r."subscriptionOutcome",r."sessionId" FROM "CreatorRealtimeReceipt" r JOIN "CreatorRealtimeSession" s ON s.id=r."sessionId"
            WHERE s."agencyId"=$1 AND s."creatorId"=$2 AND s."deviceId"=$3 AND s.incarnation=$4 AND r.seq=$5`,creator.agencyId,creator.id,device.id,input.delivery.sessionId,entry.seq);
          if(receipt?.subscriptionOutcome){items.push(receipt.subscriptionOutcome);continue;}
          // Legacy receipts prove delivery, not the historic money decision. Adopt
          // the immutable original evidence through the current safe authority.
          if(!decisions.length) {
            if(sourceEvents.length) decisions=(await ingestSource()).subscriptionOutcomes?.items || [];
            else if(grouped.has("subscriptions")) {
              const typeHash=crypto.createHash("sha256").update(`${input.batchId}|subscriptions`).digest("hex").slice(0,24);
              const adoption=await ingestNotificationFacts({db:tx,job:logicalJob,deviceId:device.id,
                result:{events:grouped.get("subscriptions"),notificationType:"subscriptions",batchKey:`run:${input.batchId}:page:subscriptions:${typeHash}:adopt-v1`,
                  finalizeCoverage:false,sourceTimezone:input.sourceTimezone,scanRunId:input.batchId,collectorVersion:"notifications-all-v5",schemaVersion:4,coverage:{subscriptions:{status:"partial"}}}});
              decisions=adoption.subscriptionDecisions || [];
            }
          }
          const key=event.notificationObservation?.identityKey || (event.notificationId ? `notification:${event.notificationId}` : event.transactionId ? `transaction:${event.transactionId}` : null);
          const modernIndex=sourceEvents.indexOf(event);
          const legacyIndex=grouped.get("subscriptions")?.indexOf(event) ?? -1;
          const value=modernIndex >= 0 ? decisions.find(item=>item.ordinal === modernIndex && item.identityKey===key) : decisions[legacyIndex];
          if(!value && event.notificationObservation && event.notificationObservation.category !== "subscriptions")continue;
          if(!value)throw Object.assign(new Error("SUBSCRIPTION_OUTCOME_UNAVAILABLE"),{code:"SUBSCRIPTION_OUTCOME_UNAVAILABLE",status:409});
          const {ordinal,...outcome}=value;
          const item={...outcome,deliverySeq:entry.seq};
          if(receipt) await tx.$executeRawUnsafe('UPDATE "CreatorRealtimeReceipt" SET "subscriptionOutcome"=$3::jsonb WHERE "sessionId"=$1 AND seq=$2',receipt.sessionId,entry.seq,JSON.stringify(item));
          items.push(item);
        }
        return {...accepted,subscriptionOutcomes:{version:1,items}};
}

module.exports = { processLiveNotificationBatch };
