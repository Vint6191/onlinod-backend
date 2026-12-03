"use strict";

const { runRetentionMutation } = require("./retention-work-context-service");
const { lockAutomationWriteCommitFences } = require("./automation-write-commit-fence-service");
const { dbAuthorityNow } = require("./db-time-authority-service");

const RETENTION_DAYS = 90;
const MAX_BATCH = 100;
const CURSOR_KEY = "retention.custom_manual_attempts.v1";
const DAY_MS = 86400000;

function readCursor(value) {
  const cursor = value?.cursor;
  if (!cursor || typeof cursor.writeId !== "string" || !Number.isInteger(cursor.writeCommitRevision)
    || !Number.isFinite(Date.parse(cursor.effectiveAt))) return null;
  return cursor;
}

async function selectPage(tx, cutoff, limit, cursor) {
  const params = [cutoff, limit];
  let after = "";
  if (cursor) {
    params.push(new Date(cursor.effectiveAt), cursor.writeId, cursor.writeCommitRevision);
    after = `AND (GREATEST(a."clientAcknowledgedAt", a."settledAt"), a."writeId", a."writeCommitRevision")
      > ($3::timestamp, $4::text, $5::integer)`;
  }
  return tx.$queryRawUnsafe(`SELECT a."writeId", a."writeCommitRevision", a."agencyId", a."creatorId",
      GREATEST(a."clientAcknowledgedAt", a."settledAt") AS "effectiveAt"
    FROM "CustomManualWriteAttempt" a
    WHERE a.receipt IS NOT NULL AND a.acknowledgement IS NOT NULL
      AND a."settledAt" IS NOT NULL AND a."clientAcknowledgedAt" IS NOT NULL
      AND GREATEST(a."clientAcknowledgedAt", a."settledAt") < $1::timestamp ${after}
    ORDER BY GREATEST(a."clientAcknowledgedAt", a."settledAt"), a."writeId", a."writeCommitRevision"
    LIMIT $2::integer`, ...params);
}

// The page cursor advances past protected attempts, so an old live consumer does
// not starve unrelated history. Cursor advancement and deletion commit together.
// Only acknowledged attempt evidence expires; the separate permission-request
// tombstone is deliberately retained, preventing an expired retry becoming a send.
async function runCustomManualAttemptRetention(options = {}) {
  const db = options.db || require("../prisma");
  const limit = Math.max(1, Math.min(MAX_BATCH, Math.trunc(Number(options.limit) || MAX_BATCH)));
  return runRetentionMutation(async tx => {
    const now = options.authorityNow ? new Date(options.authorityNow) : await dbAuthorityNow({ db: tx });
    if (!Number.isFinite(now.getTime())) throw new TypeError("Invalid Custom attempt retention authority time");
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS);
    await tx.$executeRawUnsafe(`INSERT INTO "SystemSetting" (id, key, value, "updatedAt")
      VALUES ($1, $1, '{"cursor":null}'::jsonb, $2::timestamp) ON CONFLICT (key) DO NOTHING`, CURSOR_KEY, now);
    const [setting] = await tx.$queryRawUnsafe(`SELECT value FROM "SystemSetting" WHERE key=$1 FOR UPDATE`, CURSOR_KEY);
    const cursor = readCursor(setting?.value);
    const page = await selectPage(tx, cutoff, limit, cursor);

    let deleted = 0;
    if (page.length) {
      // Same fence as grant, settlement and Custom projection. Re-read all live
      // consumers after acquiring it; a pre-lock snapshot is not delete authority.
      await lockAutomationWriteCommitFences({ db: tx, scopes: page });
      const keys = JSON.stringify(page.map(row => ({ writeId: row.writeId, writeCommitRevision: row.writeCommitRevision })));
      await tx.$queryRawUnsafe(`SELECT a."writeId", a."writeCommitRevision" FROM "CustomManualWriteAttempt" a
        JOIN jsonb_to_recordset($1::jsonb) k("writeId" text, "writeCommitRevision" integer)
          ON a."writeId"=k."writeId" AND a."writeCommitRevision"=k."writeCommitRevision"
        ORDER BY a."writeId", a."writeCommitRevision" FOR UPDATE OF a`, keys);
      deleted = Number(await tx.$executeRawUnsafe(`DELETE FROM "CustomManualWriteAttempt" a
        USING jsonb_to_recordset($1::jsonb) k("writeId" text, "writeCommitRevision" integer)
        WHERE a."writeId"=k."writeId" AND a."writeCommitRevision"=k."writeCommitRevision"
          AND a.receipt IS NOT NULL AND a.acknowledgement IS NOT NULL
          AND a."settledAt" < $2::timestamp AND a."clientAcknowledgedAt" < $2::timestamp
          AND NOT EXISTS (SELECT 1 FROM "AutomationDelivery" d
            WHERE d.id=a."writeId" AND d."agencyId"=a."agencyId" AND d."creatorId"=a."creatorId"
              AND (d.status NOT IN ('COMPLETED','FAILED','SKIPPED','CANCELED')
                OR d."failureCode"='outcome_unresolved_do_not_retry'
                OR d."failureCategory"='OUTCOME_UNKNOWN_RECONCILE'
                OR d.result->>'outcomeState' IN ('RECONCILE_REQUIRED','UNRESOLVED_DO_NOT_RETRY','UNRESOLVED_NO_RETRY')) OFFSET 0)
          AND NOT EXISTS (SELECT 1 FROM "ProviderOperationalDebt" debt
            WHERE debt."agencyId"=a."agencyId" AND debt."creatorId"=a."creatorId"
              AND debt."debtClass"='CUSTOM_EXTERNAL_PROJECTION_DEBT'
              AND debt."objectType"='AutomationDelivery' AND debt."objectId"=a."writeId" OFFSET 0)
          AND NOT EXISTS (SELECT 1 FROM "DomainWorkItem" work
            WHERE work."agencyId"=a."agencyId" AND work."creatorId"=a."creatorId"
              AND work."workClass"='CUSTOM_EXTERNAL_PROJECTION'
              AND work."objectType"='AutomationDelivery' AND work."objectId"=a."writeId"
              AND (work."isOutstanding" OR work."requestedRevision">work."completedRevision" OR work.state='CLAIMED') OFFSET 0)`, keys, cutoff));
    }
    const last = page.at(-1);
    const next = page.length === limit ? {
      effectiveAt: new Date(last.effectiveAt).toISOString(),
      writeId: last.writeId, writeCommitRevision: last.writeCommitRevision,
    } : null;
    await tx.$executeRawUnsafe(`UPDATE "SystemSetting" SET value=$2::jsonb, "updatedAt"=$3::timestamp WHERE key=$1`,
      CURSOR_KEY, JSON.stringify({ cursor: next }), now);
    return { label: "customManualWriteAttempt.acknowledged_90d", deleted, scanned: page.length,
      protected: page.length - deleted, hasMore: page.length === limit, limit };
  }, db);
}

module.exports = { runCustomManualAttemptRetention, RETENTION_DAYS, MAX_BATCH, CURSOR_KEY };
