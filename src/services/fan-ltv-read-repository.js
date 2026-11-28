"use strict";
const { normalizeCreatorOverviewRangeKey, displayRangeBounds, utcDay }=require('./analytics-range-contract');
const { sourceKey }=require('./fan-ltv-projection-service');
const { ledgerAuthoritySql, freshSql }=require('./earnings-live-read-sql');

// This read never asks the provider for a scan, creates work, or reads financial
// history/fan lists. Its data is one committed snapshot and bounded debt probes.
async function readFanLtv({db,creatorId,rangeKey='30d',now=new Date()}) {
 const range=normalizeCreatorOverviewRangeKey(rangeKey),today=utcDay(now).toISOString().slice(0,10);
 // Amount, generation, currency and freshness belong to one PostgreSQL
 // statement snapshot. A later coverage read could otherwise certify an old
 // LTV amount using the proof of a different, newly published money version.
 const [row]=await db.$queryRawUnsafe(`WITH source AS (
  SELECT id,"agencyId" FROM "CreatorAccount" WHERE id=$1 AND "deletedAt" IS NULL
 ),${ledgerAuthoritySql('source')}
 SELECT p.*,s.snapshot,s.stage,s."sourceKey",a."unsupportedCurrency",a.publishing,
  ${freshSql('$2')} AS "coverageFresh",
  EXISTS(SELECT 1 FROM "FanLtvChange" x WHERE x."creatorId"=c.id) AS dirty,
  EXISTS(SELECT 1 FROM "FanLtvReceipt" x WHERE x."creatorId"=c.id AND x."nextDueAt"<=$2) AS due,
  EXISTS(SELECT 1 FROM "DomainWorkItem" w WHERE w."creatorId"=c.id AND w."workClass"='FAN_LTV_PROJECTION'
    AND w."isOutstanding" AND w.state='RECONCILE_REQUIRED') AS failed
 FROM source c JOIN "CreatorEarningsLedgerProof" p ON p."creatorId"=c.id AND p."agencyId"=c."agencyId"
 JOIN ledger_authority a ON a.id=c.id
 LEFT JOIN "FanLtvState" s ON s."creatorId"=c.id AND s."agencyId"=c."agencyId"
 `,creatorId,now);
 const snapshot=row?.snapshot?.version===1?row.snapshot:null;
 let available=Boolean(snapshot);const sameSource=Boolean(snapshot&&snapshot.sourceKey===sourceKey(row));
 const unsupportedCurrency = row?.unsupportedCurrency === true;
 if (unsupportedCurrency) available=false;
 const pending=!snapshot||!sameSource||row.stage!=='LIVE'||row.dirty||row.due||snapshot.windowDay!==today
  ||snapshot.proofGeneration!==row.generation||snapshot.throughAt!==row.throughAt.toISOString()||row.publishing===true;
 const periodAvailable=Boolean(snapshot?.ranges?.[range]);
 const periodDay=snapshot?.asOf&&Number.isFinite(Date.parse(snapshot.asOf))?new Date(snapshot.asOf):now;
 const bounds=displayRangeBounds(range,periodDay);
 const allTime=available?{...snapshot.ranges.all,medianCents:snapshot.medianCents,
  historyComplete:snapshot.historyComplete,complete:snapshot.historyComplete&&snapshot.ranges.all.attributionComplete}:null;
 const period=available&&periodAvailable?{...snapshot.ranges[range],rangeKey:range,startAt:bounds.startAt.toISOString(),endAt:bounds.endAt.toISOString(),
  historyComplete:snapshot.historyComplete||(new Date(snapshot.fromAt)<=bounds.startAt&&new Date(snapshot.throughAt)>=bounds.endDay)}:null;
 return {version:1,available,pending:Boolean(pending),fresh:available&&!pending&&row?.coverageFresh===true,
  unavailableReason:unsupportedCurrency?'UNSUPPORTED_CURRENCY':null,
  state:unsupportedCurrency?'UNSUPPORTED_CURRENCY':row?.failed?'NEEDS_ATTENTION':!available?'PREPARING':pending?'UPDATING':'READY',
  asOf:snapshot?.asOf||null,fromAt:snapshot?.fromAt||null,throughAt:snapshot?.throughAt||null,allTime,period};
}
module.exports={readFanLtv};
