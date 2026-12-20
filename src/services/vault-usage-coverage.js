"use strict";

const { planCtes, sourceOutdated, attachmentCases } = require("./media-coverage-service");
const { exactMediaCount } = require("./media-read-page");

// Only the durable producer decision qualifies. A generic failure, HTTP
// code, or text left by legacy queue repair is not a provider observation.
const terminalSql = `CASE WHEN status='UNAVAILABLE'
  AND "dialogRetryState"->>'generation' = generation::text
  AND "dialogRetryState"->>'knownCount' ~ '^[0-9]{1,12}$'
  AND "dialogRetryState"->>'terminal' IN ('FAN_DELETED','FAN_BLOCKED','ACCESS_CLOSED')
  AND "lastError" = 'DIALOG_TERMINAL:' || ("dialogRetryState"->>'terminal')
  THEN "dialogRetryState"->>'terminal' END`;

// Manifest dates and sentAt are normalized to UTC with millisecond precision
// before persistence. Reject malformed dates without throwing on a JSON cast.
function validDate(value) {
  return `(${value} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
    AND ${value} > '1970-01-01T00:00:00.000Z'
    AND pg_input_is_valid(${value},'timestamptz')) IS TRUE`;
}

// Share the R1 plan, epoch/revision fences and linkage checks. Unknown price
// alone is not a missing attachment. An explicitly terminal dialog needs
// delivery of the known archive only, without having reached history end.
async function readUsageDelivery(db, agencyId, creatorId, now) {
  const [row] = await db.$queryRawUnsafe(
    `/* vault_usage_coverage_v2 */
    WITH ${planCtes}
    plan AS (
      SELECT *, ${terminalSql} AS terminal FROM checked
    ), evidence AS (
      SELECT COUNT(DISTINCT "dialogId") AS dialogs, COUNT("sourceKey") AS linked,
        BOOL_OR(NOT "initialScanComplete" OR "incrementalGapOpen" OR status NOT IN ('READY','COMPLETED'))
          FILTER (WHERE terminal IS NULL) AS withheld,
        BOOL_OR(CASE WHEN terminal IS NULL THEN false
          WHEN latest->>'reason'='VAULT_MEDIA_DELETED' THEN true
          WHEN "dialogRetryState"->>'knownCount'='0' THEN false ELSE
          "sourceKey" IS NULL OR version IS DISTINCT FROM '2' OR "factProtocol" IS DISTINCT FROM 2
          OR (latest ? 'capturedAt' AND NOT (${validDate("(latest->>'capturedAt')")}))
          OR latest->'evidenceVersion' IS DISTINCT FROM '2'::jsonb
          OR (latest->'delivered' IS DISTINCT FROM 'true'::jsonb AND latest->'complete' IS DISTINCT FROM 'true'::jsonb)
          OR ("dialogRetryState"->>'usageEpoch') IS NULL
          OR latest->>'epoch' IS DISTINCT FROM "dialogRetryState"->>'usageEpoch'
          OR expected->>'epoch' IS DISTINCT FROM "dialogRetryState"->>'usageEpoch'
          OR "sourceKey" IS DISTINCT FROM 'local-snapshot:' || encode(sha256(convert_to($1,'UTF8') ||
            decode('00','hex') || convert_to(COALESCE("dialogRetryState"->>'usageDialogId',"dialogId"),'UTF8')),'hex')
          OR CASE WHEN latest->>'revision' ~ '^[0-9]{1,20}$' AND "dialogRetryState"->>'usageRevision' ~ '^[0-9]{1,20}$'
            AND expected->>'revision' ~ '^[0-9]{1,20}$' AND latest->>'messageCount' ~ '^[0-9]{1,12}$'
            THEN (latest->>'revision')::numeric < GREATEST((expected->>'revision')::numeric,
                   ("dialogRetryState"->>'usageRevision')::numeric)
              OR (latest->>'messageCount')::bigint < ("dialogRetryState"->>'knownCount')::bigint
            ELSE true END END) AS undelivered,
        BOOL_OR("sourceKey" IS NULL) FILTER (WHERE terminal IS NULL) AS missing,
        BOOL_OR(${sourceOutdated}) FILTER (WHERE terminal IS NULL) AS outdated,
        COUNT(DISTINCT CASE WHEN latest->>'epoch' LIKE 'sqlite:%' THEN 'sqlite:' ELSE latest->>'epoch' END)
          FILTER (WHERE terminal IS NULL) AS epochs,
        MAX(latest->>'fromAt') FILTER (WHERE terminal IS NULL AND latest->>'boundary'='window') AS "fromAt",
        BOOL_OR(version IS DISTINCT FROM '2' OR "factProtocol" IS DISTINCT FROM 2 OR awaiting IS NOT NULL
          OR (latest ? 'capturedAt' AND NOT (${validDate("(latest->>'capturedAt')")}))
          OR latest->'evidenceVersion' IS DISTINCT FROM '2'::jsonb OR latest->'complete' IS DISTINCT FROM 'true'::jsonb
          OR NOT (${validDate("completed")}) OR completed > $4::text
          OR latest->>'boundary' IS NULL OR latest->>'boundary' NOT IN ('end','window')
          OR (latest->>'boundary'='window' AND (NOT (${validDate("(latest->>'fromAt')")}) OR latest->>'fromAt' > $4::text))
          OR unknowns IS NULL OR (unknowns>0 AND COALESCE(reason,'') NOT IN ('PRICE_UNKNOWN','OPEN_UNKNOWN','PURCHASE_EVIDENCE_CONFLICT','MESSAGE_EVIDENCE_INCOMPLETE')))
          FILTER (WHERE terminal IS NULL) AS partial,
        SUM(hashtextextended(ROW("dialogId",terminal,expected,latest,"updatedAt")::text,0))::text AS revision
      FROM plan
    )
    SELECT d.id, d."completedAt", h."fromAt", h.revision,
      CASE WHEN d."agencyId" IS DISTINCT FROM $2 OR d.generation IS NULL
        OR d.status<>'COMPLETED' OR d."pagesProcessed"<1 OR d.progress->'hasMore' IS DISTINCT FROM 'false'::jsonb
        OR CASE WHEN d.progress->>'dialogsFound' ~ '^[0-9]{1,12}$'
           THEN (d.progress->>'dialogsFound')::bigint <> h.dialogs ELSE true END
        THEN 'DIALOG_DISCOVERY_INCOMPLETE'
      WHEN h.withheld THEN 'DIALOG_HISTORY_INCOMPLETE'
      WHEN h.undelivered THEN 'MEDIA_TERMINAL_PENDING'
      WHEN h.missing THEN 'MEDIA_SOURCE_MISSING'
      WHEN h.partial THEN 'MEDIA_SOURCE_PARTIAL'
      WHEN h.outdated OR h.epochs>1 THEN 'MEDIA_SOURCE_OUTDATED'
      -- Each distinct manifest has one expected plan key; there is at
      -- most one plan row for a dialog. Count instead of materializing
      -- the joined JSON for a second anti-join.
      WHEN h.linked<>(SELECT COUNT(*) FROM manifest) THEN 'MEDIA_SOURCE_UNMATCHED'
      WHEN EXISTS(SELECT 1 FROM "CreatorMediaMessageEvidence" WHERE "creatorId"=$1 AND (dirty OR "pendingFacts"))
        OR EXISTS(SELECT 1 FROM "CreatorMediaMessageFinancialState" WHERE "creatorId"=$1 AND dirty)
        OR ${require("./earnings-coverage-service").financialPublicationPendingSql("$1")}
        THEN 'MEDIA_ATTACHMENTS_PENDING'
      ${attachmentCases}
      ELSE NULL END AS reason
    FROM evidence h LEFT JOIN discovery d ON true`,
    creatorId,
    agencyId,
    [...require("./media-financial-projection-service").paidStatuses],
    now.toISOString()
  );
  return row;
}

// A historical positive is outside X only if *every* delivery has a reliable
// date strictly before X. A legacy contribution, count mismatch, undated fact
// or the exact boundary is retained as USED. The same predicate drives the
// aggregate, the paginated list and the bounded intelligence batch.
const windowNegative = `(a."sentCount"=0 OR (SELECT COUNT(*)=a."sentCount" AND
    BOOL_AND(${validDate("(f.payload->>'sentAt')")} AND f.payload->>'sentAt' < $4::text)
    FROM "CreatorMediaUsageFact" f WHERE f."agencyId"=a."agencyId"
      AND f."creatorId"=a."creatorId" AND f."mediaId"=a."mediaId")) IS TRUE`;

async function windowRows(db, agencyId, creatorId, pipeline, { ids, offset, limit, type }) {
  const params = [agencyId, creatorId, pipeline.messagesCatalog.catalogProof.generation, pipeline.collectionFromAt];
  return db.$queryRawUnsafe(
    `SELECT ${ids ? 'a."mediaId"' : "a.*"} FROM "CreatorMediaAsset" a
    WHERE a."agencyId"=$1 AND a."creatorId"=$2 AND a."catalogActive" AND a."catalogGeneration"=$3
      AND BTRIM(a."mediaId")<>'' AND ${windowNegative}
      ${
        ids
          ? 'AND a."mediaId"=ANY($5::text[])'
          : 'AND ($5::text IS NULL OR a."mediaType"=$5) ORDER BY a."lastSeenAt" DESC,a."mediaId" DESC LIMIT $6::int OFFSET $7::bigint'
      }`,
    ...params,
    ...(ids ? [ids] : [type, limit, offset])
  );
}

function coverageFields(pipeline) {
  const {
    coverageVersion,
    coverageRevision,
    boundary,
    collectionFromAt,
    terminalUnavailable,
    terminalReasons,
    coverageLabel,
    coverageCaveat,
    validForMs,
    reasonCode,
    nextStep,
    provisionalReason,
    authoritative,
  } = pipeline;
  return {
    coverageVersion,
    coverageRevision,
    boundary,
    collectionFromAt,
    terminalUnavailable,
    terminalReasons,
    coverageLabel,
    coverageCaveat,
    validForMs,
    reasonCode,
    nextStep,
    provisionalReason,
    authoritative,
  };
}

function terminalReasons(row) {
  return Object.fromEntries(
    ["FAN_DELETED", "FAN_BLOCKED", "ACCESS_CLOSED"]
      .map((key) => [key, exactMediaCount(row[key])])
      .filter(([, count]) => count > 0)
  );
}

module.exports = { readUsageDelivery, terminalSql, terminalReasons, coverageFields, windowNegative, windowRows };
