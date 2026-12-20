"use strict";

// The grant and right to continue the paused request are separate. Status
// never mints either one, never appends capabilities and never runs cleanup.
const { runDbTransaction, lockDbAdvisoryXact } = require("./db-transaction-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { assertExecutionAccessFence } = require("./execution-access-fence-service");
const { lockBillingWriteAdmission, assertBillingWriteAdmission } = require("./billing-write-admission-service");
const { canUsePermission } = require("./team-access-control");
const { recordDecision } = require("./vault-folder-revision");
const attempts = require("./custom-manual-attempt-service");
const { permissionIdentity, fail } = attempts;
const protocol = "CUSTOM_MANUAL_LIVE_V1";
const admissionMs = 30_000,
  holdMs = 30_000,
  reconcileMs = 30 * 60_000;

function checkAdmission() {
  if (process.env.NOD_PAGE_WRITE_PAUSED === "1") {
    throw fail("CUSTOM_DELIVERY_ADMISSION_PAUSED", "Новые выдачи Custom временно остановлены.", 503);
  }
}
function conflict() {
  return fail("CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT", "Сверка относится к другой попытке выдачи.");
}
function identity(input) {
  if (input.liveProtocol !== protocol || input.authorityVersion !== "CUSTOM_MANUAL_V2") {
    throw fail("CUSTOM_DELIVERY_CLIENT_UPGRADE_REQUIRED", "Обновите Desktop для безопасной выдачи Custom.");
  }
  const actorMemberId = input.member?.id;
  const valid = (id, max) => typeof id === "string" && id.length > 0 && id.length <= max && id === id.trim();
  if (
    ![
      input.agencyId,
      actorMemberId,
      input.userId,
      input.deviceId,
      input.creatorId,
      input.dialogId,
      input.permissionRequestId,
    ].every((id) => valid(id, 180)) ||
    !valid(input.networkRequestId, 220)
  ) {
    throw fail("CUSTOM_PERMISSION_INVALID", "Missing exact physical attempt identity", 400);
  }
  if (
    !Array.isArray(input.mediaIds) ||
    !input.mediaIds.length ||
    !Number.isSafeInteger(input.priceCents) ||
    input.priceCents < 0
  ) {
    throw fail("CUSTOM_PERMISSION_INVALID", "Missing Custom request details", 400);
  }
  require("./usd-money-contract").requireUsdCurrency(input.currency, { allowMissing: true });
  const bound = permissionIdentity(input);
  if (input.requestDigest != null && input.requestDigest !== bound.requestDigest) throw conflict();
  return {
    ...bound,
    actorMemberId,
    actorUserId: input.userId,
    agencyId: input.agencyId,
    creatorId: input.creatorId,
    deviceId: input.deviceId,
    accessEpoch: input.accessEpoch,
  };
}
const keys = (b) => [b.agencyId, b.deviceId, b.permissionRequestId];
const lockKey = (b) => "custom:permission:v1:" + JSON.stringify(keys(b));
const keySql = '"agencyId"=$1::text AND "deviceId"=$2::text AND "permissionRequestId"=$3::text';

async function verifyActor(db, b, lock) {
  const { member } = await assertExecutionAccessFence({
    db,
    agencyId: b.agencyId,
    userId: b.actorUserId,
    memberId: b.actorMemberId,
    accessEpoch: b.accessEpoch,
    creatorId: b.creatorId,
    lock,
  });
  if (!(await canUsePermission({ db, member, key: "chats.reply" })))
    throw fail("FEATURE_FORBIDDEN", "chats.reply permission is required", 403);
  const device = await db.workerDevice.findFirst({
    where: { id: b.deviceId, agencyId: b.agencyId, userId: b.actorUserId },
    select: { id: true },
  });
  if (!device) throw fail("PROGRAMMATIC_WRITE_DEVICE_INVALID", "Device no longer registered", 403);
}

function match(b, row) {
  if (
    row &&
    (row.creatorId !== b.creatorId ||
      row.actorUserId !== b.actorUserId ||
      (row.actorMemberId != null && row.actorMemberId !== b.actorMemberId) ||
      row.requestDigest !== b.requestDigest)
  )
    throw conflict();
}

// READ COMMITTED. Lock acquisition is a separate statement so the snapshot
// below always starts after any live request holding this key has finished.
async function status(db, b) {
  const [row] = await db.$queryRawUnsafe(
    `
    SELECT clock_timestamp() AS "serverNow",to_jsonb(l) AS live,to_jsonb(p) AS permission,to_jsonb(f) AS decision,
      l."heldUntil",l."acceptUntil",p."grantedAt",a."actorMemberId",a.binding->>'writeCommitAt' AS "commitAt",
      a.binding->>'idempotencyKey' AS "orderKey",a.acknowledgement,d."claimUntil",d."writeCommitAt",d."failureCode"
    FROM (VALUES ($1::text,$2::text,$3::text)) AS k("agencyId","deviceId","permissionRequestId")
    LEFT JOIN "CustomManualPermissionLifecycle" l USING ("agencyId","deviceId","permissionRequestId")
    LEFT JOIN "CustomManualPermissionRequest" p USING ("agencyId","deviceId","permissionRequestId")
    LEFT JOIN "CustomFolderDecision" f USING ("agencyId","deviceId","permissionRequestId")
    LEFT JOIN "CustomManualWriteAttempt" a ON a."writeId"=p."writeId" AND a."writeCommitRevision"=p."writeCommitRevision"
    LEFT JOIN "AutomationDelivery" d ON d.id=p."writeId" AND d."writeCommitRevision"=p."writeCommitRevision"`,
    ...keys(b)
  );
  const { serverNow: now, live: l, permission: p, decision: f } = row;
  match(b, l);
  match(b, p);
  match(b, f);
  if (row.actorMemberId && row.actorMemberId !== b.actorMemberId) throw conflict();
  const base = {
    ok: true,
    protocol,
    permissionRequestId: b.permissionRequestId,
    requestDigest: b.requestDigest,
    serverNow: now,
    acceptUntil: row.acceptUntil,
    heldUntil: row.heldUntil,
    leaseUntil: row.claimUntil,
    reconcileUntil: null,
    allow: false,
    deniedBeforeGrant: false,
    reason: null,
  };
  if (!p) {
    if (l?.writeId || (f && !f.denialReason)) throw conflict();
    if (l?.stage === "INTENT" && !f && row.acceptUntil > now) return { ...base, stage: "INTENT" };
    return {
      ...base,
      stage: "NOT_ISSUED",
      deniedBeforeGrant: true,
      reason: l?.reason || f?.denialReason || (l ? "INTENT_EXPIRED" : "NO_PERMISSION"),
    };
  }
  if (l && (l.writeId !== p.writeId || l.writeCommitRevision !== p.writeCommitRevision)) throw conflict();
  const writeCommitAt = row.commitAt || row.writeCommitAt || row.grantedAt;
  const commit = {
    authorityVersion: "CUSTOM_MANUAL_V2",
    permissionRequestId: b.permissionRequestId,
    writeId: p.writeId,
    writeCommitRevision: p.writeCommitRevision,
    idempotencyKey: row.orderKey,
    writeCommitAt,
  };
  const result = { ...base, commit, reconcileUntil: new Date(+new Date(row.writeCommitAt || writeCommitAt) + reconcileMs) };
  if (!row.actorMemberId) return { ...result, stage: "EXPIRED", reason: "HISTORY_EXPIRED" };
  if (row.acknowledgement) return { ...result, stage: "SETTLED", settlementAcknowledgement: row.acknowledgement };
  if (l?.stage === "CANCELED") return { ...result, stage: "CANCELED", reason: l.reason };
  if (l?.stage === "HELD")
    return row.heldUntil > now ? { ...result, stage: "HELD" } : { ...result, stage: "CANCELED", reason: "HELD_EXPIRED" };
  // A legacy grant has no pre-dispatch proof. Treat it as possibly released.
  if (result.reconcileUntil <= now || row.failureCode === "outcome_unresolved_do_not_retry") {
    return { ...result, stage: "UNRESOLVED", reason: "RECONCILIATION_EXPIRED" };
  }
  return { ...result, stage: "RELEASED", reason: "AWAITING_RECEIPT" };
}

async function register(db, b) {
  const before = await status(db, b);
  if (before.stage !== "NOT_ISSUED" || before.reason !== "NO_PERMISSION") return before;
  await db.$executeRawUnsafe(
    `INSERT INTO "CustomManualPermissionLifecycle"
    ("agencyId","deviceId","permissionRequestId","creatorId","actorUserId","actorMemberId","accessEpoch","requestDigest","stage","acceptUntil")
    VALUES ($1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::int,$8::text,'INTENT',
       (clock_timestamp() AT TIME ZONE 'UTC') + $9::int * interval '1 ms') ON CONFLICT DO NOTHING`,
    ...keys(b),
    b.creatorId,
    b.actorUserId,
    b.actorMemberId,
    b.accessEpoch,
    b.requestDigest,
    admissionMs
  );
  return status(db, b);
}

async function deny(db, b, reason) {
  const previous = await status(db, b);
  if (previous.commit) return previous;
  const decision = await recordDecision(db, b, reason);
  await db.$executeRawUnsafe(
    `UPDATE "CustomManualPermissionLifecycle" SET stage='DENIED',reason=$4::text,
    "closedAt"=(clock_timestamp() AT TIME ZONE 'UTC') WHERE ${keySql} AND stage='INTENT'`,
    ...keys(b),
    decision
  );
  return status(db, b);
}

async function hold(db, b, input) {
  const ops = require("./programmatic-of-write-authority-service");
  const { prepareCustomManualDeliveryCommit } = require("./custom-manual-delivery-authority-service");
  const grant = await prepareCustomManualDeliveryCommit({
    ...input,
    db,
    authority: {
      reserveProgrammaticWrite: (args) =>
        ops.reserveProgrammaticWrite({ ...args, payload: { ...args.payload, permissionProtocol: protocol } }, { db }),
      startProgrammaticWrite: (args) => ops.startProgrammaticWrite(args, { db }),
      prepareProgrammaticWrite: (args) => ops.prepareProgrammaticWrite(args, { db }),
    },
  });
  const { writeId, writeCommitRevision, writeCommitAt } = grant.commit;
  const changed = await db.$executeRawUnsafe(
    `UPDATE "CustomManualPermissionLifecycle"
    SET stage='HELD',"writeId"=$4::text,"writeCommitRevision"=$5::integer,
        "heldUntil"=$6::timestamp + $7::int * interval '1 ms'
    WHERE ${keySql} AND stage='INTENT' AND "acceptUntil">(clock_timestamp() AT TIME ZONE 'UTC')`,
    ...keys(b),
    writeId,
    writeCommitRevision,
    new Date(writeCommitAt),
    holdMs
  );
  if (!changed) throw fail("CUSTOM_INTENT_EXPIRED", "Время подготовки истекло. Начните новую отправку.");
  return {
    ...(await status(db, b)),
    commit: grant.commit,
    item: grant.item,
    attemptedCustomMediaIds: grant.attemptedCustomMediaIds,
  };
}

// Bounded even during multi-tenant maintenance. An unarmed hold has never
// provided the right to call continueRequest. Only rows that still own their
// exact delivery revision can release the lane. No synthetic provider receipt.
async function expireHolds(db, agencyId, creatorId, creatorIds, now) {
  return db.$executeRawUnsafe(
    `
    WITH due AS (
      SELECT l."writeId",l."writeCommitRevision" FROM "CustomManualPermissionLifecycle" l
      WHERE l.stage='HELD' AND l."heldUntil"<=$1::timestamp
        AND ($2::text IS NULL OR l."agencyId"=$2::text)
        AND ($3::text IS NULL OR l."creatorId"=$3::text)
        AND ($4::text[] IS NULL OR l."creatorId"=ANY($4::text[]))
      ORDER BY l."heldUntil",l."writeId" LIMIT 100 FOR UPDATE SKIP LOCKED
    ), closed AS (
      UPDATE "CustomManualPermissionLifecycle" l SET stage='CANCELED',reason='HELD_EXPIRED',"closedAt"=$1::timestamp
      FROM due WHERE l."writeId"=due."writeId" AND l."writeCommitRevision"=due."writeCommitRevision" AND l.stage='HELD'
      RETURNING l."writeId",l."writeCommitRevision"
    )
    UPDATE "AutomationDelivery" d SET status='RETRY_SCHEDULED',"notBefore"=$1::timestamp,"failureCode"='custom_held_expired',
      "failureCategory"='DEFINITE_NO_WRITE_RETRYABLE',"writeCommitAt"=NULL,"claimUntil"=NULL,"claimedAt"=NULL,
      "claimedByDeviceId"=NULL,"leaseTokenHash"=NULL,"leaseRevision"="leaseRevision"+1,
      "lastCheckedAt"=$1::timestamp,"updatedAt"=$1::timestamp,
      result=jsonb_build_object('programmaticWriteKind','CUSTOM_MANUAL_SEND','outcomeState','CANCELED_BEFORE_DISPATCH')
    FROM closed WHERE d.id=closed."writeId" AND d."writeCommitRevision"=closed."writeCommitRevision"
      AND d."actionType"='CUSTOM_MANUAL_SEND' AND d.status IN ('COMMITTING','RECONCILE_REQUIRED')`,
    now,
    agencyId || null,
    creatorId || null,
    creatorId ? null : creatorIds
  );
}

async function cancelRevision(db, b, live, attempt, reason) {
  if (live.stage === "CANCELED") return status(db, b);
  if (attempt.receipt) throw fail("CUSTOM_DELIVERY_WRITE_RESULT_CONFLICT", "Уже получена точная квитанция отправки.");
  const now = await dbAuthorityNow({ db });
  const moved = await db.automationDelivery.updateMany({
    where: {
      id: live.writeId,
      agencyId: b.agencyId,
      creatorId: b.creatorId,
      actionType: "CUSTOM_MANUAL_SEND",
      writeCommitRevision: live.writeCommitRevision,
      writeCommitAt: { not: null },
      OR: [
        { status: { in: ["COMMITTING", "RECONCILE_REQUIRED"] } },
        { status: "FAILED", failureCode: "outcome_unresolved_do_not_retry" },
      ],
    },
    data: {
      status: "RETRY_SCHEDULED",
      notBefore: now,
      failureCode: "custom_canceled_before_dispatch",
      failureCategory: "DEFINITE_NO_WRITE_RETRYABLE",
      writeCommitAt: null,
      claimUntil: null,
      claimedByDeviceId: null,
      claimedAt: null,
      leaseTokenHash: null,
      leaseRevision: { increment: 1 },
      lastCheckedAt: now,
      finishedAt: null,
      lastError: null,
      error: null,
      result: { programmaticWriteKind: "CUSTOM_MANUAL_SEND", outcomeState: "CANCELED_BEFORE_DISPATCH", reason },
    },
  });
  if (moved.count !== 1) throw conflict();
  const canceled = await db.$executeRawUnsafe(
    `UPDATE "CustomManualPermissionLifecycle"
    SET stage='CANCELED',reason=$4::text,"closedAt"=$5::timestamp
    WHERE ${keySql} AND stage IN ('HELD','RELEASED')`,
    ...keys(b),
    reason,
    now
  );
  if (canceled !== 1) throw conflict();
  return status(db, b);
}

async function finish(db, b, input, cancel) {
  if (cancel && (input.notDispatched !== true || typeof input.reason !== "string" || !input.reason.trim())) {
    throw fail("CUSTOM_DISPATCH_PROOF_REQUIRED", "Нет подтверждения остановки до вызова отправки.", 400);
  }
  if (!cancel) await lockBillingWriteAdmission({ db, agencyId: b.agencyId });
  await lockAutomationWriteCommitFence({ db, agencyId: b.agencyId, creatorId: b.creatorId });
  const [live] = await db.$queryRawUnsafe(
    `SELECT * FROM "CustomManualPermissionLifecycle" WHERE ${keySql} FOR UPDATE`,
    ...keys(b)
  );
  match(b, live);
  if (!live?.writeId) {
    if (!cancel || input.writeId || input.writeCommitRevision || input.settlementToken) throw conflict();
    return deny(db, b, "CANCELED_BEFORE_GRANT");
  }
  // A cancellation with only the original request identity can lose the
  // race to a live grant. Never guess the missing revision or capability:
  // give the client only the read-only outcome, including the HELD limit.
  if (cancel && !input.writeId && !input.writeCommitRevision && !input.settlementToken) return status(db, b);
  if (
    live.writeId !== input.writeId ||
    live.writeCommitRevision !== input.writeCommitRevision ||
    input.requestDigest !== b.requestDigest
  )
    throw conflict();
  const attempt = await attempts.readAttempt(db, live.writeId, live.writeCommitRevision, true);
  match(b, attempt);
  attempts.assertCapability(attempt, input);
  if (cancel) return cancelRevision(db, b, live, attempt, input.reason.trim().slice(0, 120));
  if (live.stage !== "HELD" || attempt.receipt) return status(db, b); // Never re-authorize a release.
  if (live.accessEpoch !== b.accessEpoch) throw fail("EXECUTION_ACCESS_EPOCH_STALE", "Состав прав изменился.");
  const clock = await dbAuthorityNow({ db });
  if (live.heldUntil <= clock) return cancelRevision(db, b, live, attempt, "HELD_EXPIRED");
  const delivery = await db.automationDelivery.findUnique({ where: { id: live.writeId } });
  if (
    !delivery ||
    delivery.status !== "COMMITTING" ||
    delivery.writeCommitRevision !== live.writeCommitRevision ||
    delivery.claimedByDeviceId !== b.deviceId ||
    delivery.leaseMemberId !== b.actorMemberId ||
    delivery.payload?.permissionRequestId !== b.permissionRequestId ||
    !delivery.claimUntil
  )
    throw conflict();
  const { assertCustomManualDeliveryCommitCurrent } = require("./custom-manual-delivery-authority-service");
  await assertBillingWriteAdmission({ db, agencyId: b.agencyId, creatorId: b.creatorId });
  await assertCustomManualDeliveryCommitCurrent({ db, delivery, recheck: true });
  checkAdmission();
  const released = await db.$executeRawUnsafe(
    `WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS t)
    UPDATE "CustomManualPermissionLifecycle" SET stage='RELEASED',"releasedAt"=stamp.t
    FROM stamp WHERE ${keySql} AND stage='HELD' AND "heldUntil">stamp.t AND $4::timestamp>stamp.t`,
    ...keys(b),
    delivery.claimUntil
  );
  if (!released) return cancelRevision(db, b, live, attempt, "HELD_EXPIRED");
  const result = await status(db, b);
  return { ...result, allow: result.stage === "RELEASED", reason: null };
}

async function underIdentity(client, b, read, fn) {
  return runDbTransaction(
    client,
    async (db) => {
      if (read) await db.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      await lockDbAdvisoryXact({ db, key: lockKey(b), mode: read ? "shared" : "exclusive" });
      await verifyActor(db, b, !read);
      return fn(db);
    },
    { timeout: 30_000 }
  );
}

async function customPermission(operation, input, client = require("../prisma")) {
  const b = identity(input);
  if (operation === "permission-status") return underIdentity(client, b, true, (db) => status(db, b));
  if (operation === "cancel-live") return underIdentity(client, b, false, (db) => finish(db, b, input, true));
  checkAdmission();
  if (operation === "intent-live") return underIdentity(client, b, false, (db) => register(db, b));
  if (input.requestDigest !== b.requestDigest) throw conflict();
  if (operation === "release-live") return underIdentity(client, b, false, (db) => finish(db, b, input, false));
  if (operation !== "commit-live") throw conflict();
  let reserving = false;
  try {
    return await underIdentity(client, b, false, async (db) => {
      // Take the row lock before sampling the clock. An UPDATE can evaluate
      // its WHERE predicate before waiting on an unchanged, locked tuple.
      const [live] = await db.$queryRawUnsafe(
        `SELECT "accessEpoch" FROM "CustomManualPermissionLifecycle" WHERE ${keySql} FOR UPDATE`,
        ...keys(b)
      );
      const current = await status(db, b);
      if (current.stage !== "INTENT") return current;
      if (live.accessEpoch !== b.accessEpoch) throw fail("EXECUTION_ACCESS_EPOCH_STALE", "Состав прав изменился.");
      reserving = true;
      return hold(db, b, input);
    });
  } catch (error) {
    // A failed reserve/start/prepare rolls back as a unit. Publish only
    // deterministic refusals, and only if the same intent still owns this ID.
    // A lost COMMIT response must never become a synthetic denial.
    if (!reserving || !(error.status >= 400 && error.status < 500)) throw error;
    const folder = ["CUSTOM_DELIVERY_FOLDER_CONFLICT", "CUSTOM_DELIVERY_STALE_MEDIA", "CUSTOM_DELIVERY_NOT_READY"].includes(
      error.code
    );
    const reason = folder ? error.reason || "FOLDER_CHANGED" : error.code;
    const outcome = await underIdentity(client, b, false, (db) => deny(db, b, reason));
    if (outcome.stage !== "NOT_ISSUED") return outcome;
    if (folder && outcome.reason === reason) {
      throw Object.assign(
        fail("CUSTOM_DELIVERY_FOLDER_CONFLICT", "Состав папки изменился. Обновите состав перед доставкой."),
        {
          reason,
          deniedBeforeGrant: true,
          permissionRequestId: b.permissionRequestId,
        }
      );
    }
    return outcome;
  }
}

module.exports = { customPermission, expireHolds, protocol, checkAdmission };
