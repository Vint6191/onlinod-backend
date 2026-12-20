"use strict";

const { randomUUID } = require("node:crypto");
const { exactMediaCount } = require("./media-read-page");

// A completed history job proves that upload was scheduled, not delivered.
// Commit a bounded list of server expectations in the same transaction as
// READY. Either delivery order works. Upload takes the very same creator lock
// and retains expected, while this writer never changes its fact manifest.
async function expectUsageSources(tx, { agencyId, creatorId }, items) {
  if (!items.length) return;
  const financial = require("./media-financial-projection-service");
  const rows = new Map();
  for (const item of items) {
    const actual = item.usageDialogId || item.dialogId;
    if (actual !== item.dialogId && actual !== item.fanId) {
      throw Object.assign(new Error("MEDIA_USAGE_DIALOG_MISMATCH"), {
        code: "MEDIA_USAGE_DIALOG_MISMATCH",
        status: 409,
      });
    }
    const sourceKey = financial.sourceKey(creatorId, actual);
    const valid = Boolean(item.usageEpoch && /^[0-9]{1,20}$/.test(item.usageRevision || ""));
    // A legacy batch may make progress, but it cannot promote an old manifest.
    const expected = {
      planKey: financial.sourceKey(creatorId, item.dialogId),
      generation: String(item.generation),
      epoch: valid ? item.usageEpoch : null,
      revision: valid ? item.usageRevision : null,
      forceFull: item.forceFull === true,
    };
    rows.set(sourceKey, { id: randomUUID(), sourceKey, expected });
  }
  await financial.lock(tx, agencyId, creatorId);
  await tx.$executeRawUnsafe(
    `INSERT INTO "CreatorMediaUsageSourceState" AS state
    (id,"agencyId","creatorId","sourceKey","sourceRevision","factProtocol",coverage,"updatedAt")
    SELECT x.id,$1,$2,x."sourceKey",'awaiting-manifest',2,
      jsonb_build_object('version',2,'expected',x.expected),clock_timestamp()
    FROM jsonb_to_recordset($3::jsonb) AS x(id text,"sourceKey" text,expected jsonb)
    ON CONFLICT ("creatorId","sourceKey") DO UPDATE SET
      coverage=COALESCE(state.coverage,'{}'::jsonb) ||
        CASE WHEN state.coverage#>>'{expected,epoch}' = EXCLUDED.coverage#>>'{expected,epoch}'
          AND state.coverage#>>'{expected,revision}' ~ '^[0-9]{1,20}$'
        THEN jsonb_set(EXCLUDED.coverage,'{expected,revision}',to_jsonb(GREATEST(
          (state.coverage#>>'{expected,revision}')::numeric,
          (EXCLUDED.coverage#>>'{expected,revision}')::numeric)::text))
        ELSE EXCLUDED.coverage END,
      "updatedAt"=clock_timestamp()
    WHERE state."agencyId"=$1 AND CASE
      WHEN state.coverage#>>'{expected,generation}' ~ '^[0-9]{1,20}$'
      THEN (state.coverage#>>'{expected,generation}')::numeric <= (EXCLUDED.coverage#>>'{expected,generation}')::numeric
      ELSE true END
      AND state.coverage->'expected' IS DISTINCT FROM EXCLUDED.coverage->'expected'`,
    agencyId,
    creatorId,
    JSON.stringify([...rows.values()])
  );
}

// $1 is the already-authorized CreatorAccount PK. Read exactly the same
// snapshot as the aggregate. No fact history or buyer IDs leave PostgreSQL.
// A new incremental discovery can legitimately skip an unchanged dialog.
// Its previously committed expectation remains valid unless the plan forced
// a fresh full scan. A new initial/changed dialog starts a new expectation.
const sourceOutdated = `expected->>'epoch' IS NULL OR latest->>'epoch' IS DISTINCT FROM expected->>'epoch'
        OR (forced AND expected->>'generation' IS DISTINCT FROM generation::text)
        OR ((forced OR expected->>'forceFull'='true') AND latest->>'generation' IS DISTINCT FROM expected->>'generation')
        OR CASE WHEN latest->>'revision' ~ '^[0-9]{1,20}$' AND expected->>'revision' ~ '^[0-9]{1,20}$'
           THEN (latest->>'revision')::numeric < (expected->>'revision')::numeric ELSE true END`;
const attachmentCases = `    -- Paid MESSAGE sales without a message/fan link have no message
    -- projection row yet. Their absence cannot prove a zero either.
    WHEN EXISTS(SELECT 1 FROM "CreatorSale" s
      WHERE s."creatorId"=$1 AND s."saleType"='MESSAGE'
        AND lower(btrim(COALESCE(s."transactionStatus",'')))=ANY($3::text[])
        AND NOT EXISTS(SELECT 1 FROM "CreatorMediaSaleLink" l
          WHERE l."saleId"=s.id AND l."creatorId"=s."creatorId" AND l."agencyId"=s."agencyId"
            AND l."proofActive" AND l."sourceKey" IS NOT NULL AND l."messageId" IS NOT NULL))
      THEN 'MEDIA_ATTACHMENTS_PENDING'
    WHEN EXISTS(SELECT 1 FROM "CreatorMediaMessageFinancialState" f
      WHERE f."creatorId"=$1 AND f."proofActive" AND NOT EXISTS (
        SELECT 1 FROM "CreatorMediaMessageEvidence" e
        WHERE e."creatorId"=$1 AND e."sourceKey"=f."sourceKey" AND e."messageId"=f."messageId"))
      THEN 'MEDIA_ATTACHMENTS_PENDING'
`;
const planCtes = `  discovery AS (
    SELECT r."agencyId",r.id,r."completedAt",r.status,r.generation,r.progress,r."pagesProcessed",
      COALESCE((r.continuation->'forceChildFull')='true'::jsonb,
        (j.params->'forceChildFull')='true'::jsonb,false) AS forced
    FROM "DialogScanRun" r LEFT JOIN "JobInstance" j ON j.id=r."jobId"
    WHERE r."creatorId"=$1 AND r."dialogId"='__dialog_discovery__'
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1
  ),
  manifest AS MATERIALIZED (
    SELECT s."sourceKey",s."agencyId",s."updatedAt",s.coverage->>'version' AS version,
      s.coverage->>'awaitingCompleteReason' AS awaiting,s."factProtocol",s.coverage->'expected' AS expected,
      s.coverage->'latest' AS latest,s.coverage->>'completedAt' AS completed,
      s.coverage->>'unknownReason' AS reason,
      CASE WHEN s.coverage->>'unknownMessageCount' ~ '^[0-9]{1,12}$'
        THEN (s.coverage->>'unknownMessageCount')::bigint END AS unknowns
    FROM "CreatorMediaUsageSourceState" s WHERE s."creatorId"=$1
  ),
  checked AS (
    SELECT st."dialogId",st."initialScanComplete",st.status,st."incrementalGapOpen",st.generation,
      m.*,d.forced,st."lastError",st."dialogRetryState"
    FROM discovery d
    JOIN "DialogScanState" st ON st."agencyId"=d."agencyId" AND st."creatorId"=$1
      AND st.generation=d.generation AND st."dialogId" NOT IN ('__dialog_discovery__','__dialog_history_batch__')
    LEFT JOIN manifest m ON m."agencyId"=st."agencyId" AND m.expected->>'planKey' =
      'local-snapshot:' || encode(sha256(convert_to(st."creatorId",'UTF8') ||
        decode('00','hex') || convert_to(st."dialogId",'UTF8')),'hex')
  ),
`;
const coverageCtes = `
${planCtes}  history AS (
    SELECT COUNT(DISTINCT "dialogId") AS dialogs,
      BOOL_OR(NOT "initialScanComplete" OR "incrementalGapOpen" OR status NOT IN ('READY','COMPLETED')) AS withheld,
      BOOL_OR("sourceKey" IS NULL) AS missing,
      BOOL_OR(${sourceOutdated}) AS outdated
    FROM checked
  ),
  coverage AS (
    SELECT COALESCE(SUM(unknowns),0)::bigint AS unknowns, MIN(reason) FILTER(WHERE unknowns>0) AS reason,
      -- A Dialogs epoch covers the creator, SQLite creates one per dialog.
      -- Each is independently checked against its own expected epoch above.
      COUNT(DISTINCT CASE WHEN latest->>'epoch' LIKE 'sqlite:%' THEN 'sqlite:'
        ELSE latest->>'epoch' END) AS epochs,
      BOOL_OR(latest->>'boundary'='window') AS limited,
      BOOL_OR("factProtocol"<>2 OR latest->'evidenceVersion' IS DISTINCT FROM '2'::jsonb
        OR latest->'complete' IS DISTINCT FROM 'true'::jsonb OR completed IS NULL
        OR (latest ? 'capturedAt' AND COALESCE(latest->>'capturedAt','') <= '1970-01-01T00:00:00.000Z')
        OR latest->>'boundary' IS NULL OR latest->>'boundary' NOT IN ('end','window')
        OR unknowns IS NULL) AS partial
    FROM manifest
  )`;

const coverageColumns = `
  c.unknowns AS "unknownMessageCount",
  CASE WHEN d.generation IS NULL THEN 'DIALOG_DISCOVERY_MISSING'
    WHEN d.status<>'COMPLETED' OR d."pagesProcessed"<1 OR d.progress->'hasMore' IS DISTINCT FROM 'false'::jsonb
      OR CASE WHEN d.progress->>'dialogsFound' ~ '^[0-9]{1,12}$'
         THEN (d.progress->>'dialogsFound')::bigint <> h.dialogs ELSE true END
      THEN 'DIALOG_DISCOVERY_INCOMPLETE'
    WHEN h.withheld THEN 'DIALOG_HISTORY_INCOMPLETE'
    WHEN h.missing THEN 'MEDIA_SOURCE_MISSING'
    WHEN c.partial THEN 'MEDIA_SOURCE_PARTIAL'
    WHEN h.outdated OR c.epochs>1 THEN 'MEDIA_SOURCE_OUTDATED'
    WHEN c.limited THEN 'MEDIA_HISTORY_WINDOW_LIMITED'
    WHEN c.unknowns>0 THEN COALESCE(c.reason,'MESSAGE_STATE_UNKNOWN')
    WHEN NOT EXISTS(SELECT 1 FROM "VaultUnsortedSnapshot" v WHERE v."creatorId"=$1
      AND v."agencyId"=d."agencyId" AND v.payload->>'lastFullScanAt' IS NOT NULL
      AND v.payload->'scan'->>'status'='COMPLETED' AND v.payload->'scan'->'catalogVerified'='true'::jsonb)
      THEN 'VAULT_CATALOG_INCOMPLETE'
${attachmentCases}    WHEN EXISTS(SELECT 1 FROM "CreatorMediaAsset" WHERE "creatorId"=$1 AND "catalogActive"
      AND "revenueUnknownCount">0) THEN 'NET_UNKNOWN'
    ELSE NULL END AS "coverageReason"`;
const coverageJoins = "CROSS JOIN coverage c CROSS JOIN history h LEFT JOIN discovery d ON true";

function mediaRevenueFields(row, state, key = "revenueCents") {
  const unknown = exactMediaCount(row?.revenueUnknownCount);
  const complete = state.ready && state.available && !unknown;
  const cents = exactMediaCount(row?.revenueCents);
  return {
    [key]: complete ? cents : null,
    knownNetCents: state.knownAvailable && (complete || cents > 0) ? cents : null,
    revenueUnavailableReason: complete ? null : state.unavailableReason || "NET_UNKNOWN",
    revenueUnknownCount: unknown,
    unknownMessageCount: state.unknownMessageCount,
    revenueAvailable: complete,
    revenuePending: state.pending,
    revenueComplete: complete,
  };
}

module.exports = { planCtes, sourceOutdated, attachmentCases, expectUsageSources, coverageCtes, coverageColumns, coverageJoins, mediaRevenueFields };
