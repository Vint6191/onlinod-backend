'use strict';

// A5 one-off. Never called by startup, requests or a scheduler.
// A legacy operator wrote "block" (verb) or manualDecision. Only the old
// audience admission wrote all three "blocked" markers in the same UPDATE.
const { parseArgs } = require('node:util');
const { runDbTransaction } = require('../src/services/db-transaction-service');
const { lockSfsScope } = require('../src/services/sfs-mutation-authority-service');

const classification = `CASE
  WHEN c."manualDecision" IS NOT NULL OR c."skipReason"='block' OR c."latestError"='block'
    THEN 'manual'
  WHEN c."decisionRevision"=0 AND c."skipReason"='blocked'
    AND c."latestError"='blocked' AND c."eligibilityReason"='blocked'
    AND c."latestDeliveryId" IS NULL AND c."latestStatus" IS NULL AND c."latestActionType" IS NULL
    AND c."snapshotRunId" IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM "AutomationDelivery" d
      WHERE d."agencyId"=c."agencyId" AND d."creatorId"=c."creatorId" AND d."moduleKey"='likes'
        AND d."actionType"='LIKE_POST' AND (d."targetId"=c."contentId"
          OR d."idempotencyKey"='like_post:'||c."creatorId"||':'||c."contentId")
    ) THEN 'recoverable'
  ELSE 'ambiguous' END`;

const scopeSql = `FROM "AutomationContentCandidate" c
  JOIN "CreatorAccount" a ON a.id=c."creatorId" AND a."agencyId"=c."agencyId" AND a."deletedAt" IS NULL
  WHERE c."contentType"='post' AND c.state='BLOCKED'
  AND ($1::text IS NULL OR c."agencyId"=$1) AND ($2::text IS NULL OR c."creatorId"=$2)`;

const reportSql = `SELECT ${classification} AS category, count(*) AS n
  ${scopeSql} GROUP BY category`;

async function repair({db, agencyId=null, creatorId=null, apply=false, batchSize=100}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new Error('Invalid batch size (1–100)');
  const result = { apply, recoverable:0, ambiguous:0, manual:0, changed:0 };
  for (const row of await db.$queryRawUnsafe(reportSql,agencyId,creatorId)) result[row.category]=Number(row.n);
  if (!apply || !result.recoverable) return result;

  let after = null;
  for (;;) {
    const rows = await db.$queryRawUnsafe(`SELECT c.id,c."agencyId",c."creatorId",c.generation,c."snapshotRunId"
      ${scopeSql} AND ($3::text IS NULL OR c.id>$3) AND (${classification})='recoverable'
      ORDER BY c.id LIMIT $4`,agencyId,creatorId,after,batchSize);
    if (!rows.length) break;
    after = rows.at(-1).id;
    for (const batch of Object.values(Object.groupBy(rows, row=>row.creatorId))) {
      // Same lifecycle -> creator -> automation order as control writers.
      // Check the generation and full evidence again under the fence. Never
      // promote a post directly to ELIGIBLE or reopen a closed delivery.
      result.changed += await runDbTransaction(db, async tx => {
        const creator = await lockSfsScope(tx,batch[0]);
        if (!creator || creator.deletedAt) return 0;
        return tx.$executeRawUnsafe(`UPDATE "AutomationContentCandidate" c
          SET state=CASE WHEN EXISTS(
             SELECT 1 FROM "SubscriberDirectoryState" s WHERE s."agencyId"=c."agencyId"
             AND s."creatorId"=c."creatorId" AND s."currentRunId"=c."snapshotRunId"
          ) THEN 'DISCOVERED' ELSE 'STALE' END,
          "skipReason"=NULL,"latestError"=NULL,"eligibilityReason"=NULL,
          "decisionRevision"=c."decisionRevision"+1,"updatedAt"=clock_timestamp() AT TIME ZONE 'UTC'
          FROM jsonb_to_recordset($1::jsonb) AS src(id text,"agencyId" text,"creatorId" text,generation integer,"snapshotRunId" text)
          WHERE c.id=src.id AND c."agencyId"=src."agencyId" AND c."creatorId"=src."creatorId"
            AND c.generation=src.generation AND c."snapshotRunId"=src."snapshotRunId"
            AND c."contentType"='post' AND c.state='BLOCKED' AND (${classification})='recoverable'`, JSON.stringify(batch));
      });
    }
    if (rows.length < batchSize) break;
  }
  return result;
}

module.exports = { repair, reportSql };
if (require.main === module) {
  const {values} = parseArgs({ options: {
    'dry-run': {type:'boolean'}, apply:{type:'boolean'}, 'agency-id':{type:'string'}, 'creator-id':{type:'string'},
  }});
  if (values.apply && values['dry-run']) throw new Error('Choose --dry-run or --apply');
  const db = require('../src/prisma');
  repair({ db, apply:values.apply===true, agencyId:values['agency-id'], creatorId:values['creator-id'] })
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.code || error.message); process.exitCode=1; })
    .finally(()=>db.$disconnect());
}
